import {projectTest} from '../../helpers/case-test.mjs';
const test=projectTest(import.meta.url);
import assert from '../../helpers/assert.mjs';
import {makePortable,parsePortable} from '../../../public/portable.js';
import {measureApproximateEffectiveFrameRate} from '../../../public/repeat-model.js';
import {approximateEffectiveFrameRateHTML} from '../../../public/repeat-view.js';
import {repeatReportFixture} from '../repeat/tools/repeat-report-fixture.mjs';

const save=(report,extra={})=>makePortable({results:[{entryId:'fixture',report}],applicationVersion:'protocol-test',...extra});
const read=value=>parsePortable(JSON.stringify(value));

test('[portable-repeat] legacy 0.4 and draft 0.5 method-1/2 data retain their original evidence',()=>{
  for(const version of [1,2])for(const formatVersion of ['0.4','0.5']){
    const report=repeatReportFixture({version}),wire={...save(report),formatVersion};delete wire.requires;
    const imported=read(wire);assert.deepEqual(imported.results[0].report,report);
    const exported=makePortable({...imported,applicationVersion:'new-exporter'});assert.equal(exported.formatVersion,'0.5');
    const restored=read(exported).results[0].report;
    assert.deepEqual(restored,report);assert.deepEqual(exported.requires,['repeat/'+version]);
    assert.equal(Object.hasOwn(report.repeatAnalysis,'fingerprint'),false);
    assert.equal(Object.hasOwn(restored.repeatAnalysis,'effectiveFrameRate'),false);
    assert.equal(Object.hasOwn(restored.repeatAnalysis,'approximateEffectiveFrameRate'),false);
    assert.equal(Object.hasOwn(restored.repeatAnalysis,'nonAdjacentFingerprintRuns'),false);
    assert.equal(Object.hasOwn(restored.repeatAnalysis,'duplicateFingerprintFrames'),false);
    if(version===1&&formatVersion==='0.4'){
      report.repeatAnalysis.effectiveFrameRate={method:'adjacent-exact-presentation-span/v1',fps:12.5};
      assert.throws(()=>save(report),/有效帧率/);
    }
  }
  const report=repeatReportFixture();
  report.repeatAnalysis.nonAdjacentFingerprintRuns=0;
  assert.deepEqual(read(save(report)).results[0].report,report);
  for(const invalid of [-1,0.5,4,'0',null]){
    report.repeatAnalysis.nonAdjacentFingerprintRuns=invalid;
    assert.throws(()=>save(report),/非相邻同指纹复现段数/);
  }
  report.repeatAnalysis.nonAdjacentFingerprintRuns=0;
  report.repeatAnalysis.duplicateFingerprintFrames=3;
  assert.deepEqual(read(save(report)).results[0].report,report);
  for(const invalid of [-1,0.5,5,'3',null]){
    report.repeatAnalysis.duplicateFingerprintFrames=invalid;
    assert.throws(()=>save(report),/全片同指纹重复帧数/);
  }
  report.repeatAnalysis.duplicateFingerprintFrames=0;
  report.repeatAnalysis.nonAdjacentFingerprintRuns=1;
  assert.throws(()=>save(report),/帧数\/段数关系/);
  for(const legacy of [repeatReportFixture({version:1}),repeatReportFixture({algorithm:'sha256'})]){
    legacy.repeatAnalysis.duplicateFingerprintFrames=0;
    assert.throws(()=>save(legacy),/全片同指纹重复帧数/);
  }

  const measured=repeatReportFixture(),repeat=measured.repeatAnalysis;
  const {frames,timeBase,timeline,differenceConfiguration}=repeat;
  // With 125 samples, FFmpeg's 0.001 threshold is exactly SAD 32 (8-bit) or 128 (10-bit).
  // These pairs differ in one sample by more than two codes, including at the boundary.
  for(const [peak,limit] of [[255,32],[1023,128]]){
    const boundaryFrames=frames.map((frame,i)=>{
      if(i<2)return frame;
      const sad=limit+i-3;
      return {...frame,equalPrevious:false,difference:[[sad,1,sad,sad,125,0,0]]};
    });
    const result=measureApproximateEffectiveFrameRate(boundaryFrames,timeBase,timeline,{peak,components:[{samples:125}]});
    assert.equal(result.duplicateFrames,3);
    assert.equal(result.fps,0.4);
  }

  repeat.approximateEffectiveFrameRate=measureApproximateEffectiveFrameRate(frames,timeBase,timeline,differenceConfiguration);
  assert.equal(repeat.approximateEffectiveFrameRate.fps,0.4);
  const wire=save(measured),imported=read(wire).results[0].report;
  assert.deepEqual(read(save(imported)).results[0].report,measured);
  assert.match(approximateEffectiveFrameRateHTML(imported.repeatAnalysis.approximateEffectiveFrameRate),/title="静止检测均差阈值 0\.001".*<strong>0\.4 fps<\/strong><\/div>/);
  for(const invalid of [{noise:'0.001'},{duplicateFrames:4},{fps:0.2},{method:'unknown'}]){
    const broken=structuredClone(wire);
    Object.assign(broken.results[0].report.repeatAnalysis.approximateEffectiveFrameRate,invalid);
    assert.throws(()=>read(broken),/相邻近似判重有效帧率/);
  }
  const noLastDuration=[...frames.slice(0,-1),{...frames.at(-1),duration:null}];
  const unavailable=measureApproximateEffectiveFrameRate(noLastDuration,timeBase,timeline,differenceConfiguration);
  assert.deepEqual(unavailable,{...repeat.approximateEffectiveFrameRate,fps:null,reason:'invalid-last-duration'});
  assert.match(approximateEffectiveFrameRateHTML(unavailable),/无法计算.*末帧时长/);
});

test('[portable-repeat] shared generic descriptors preserve SHA-256 SHA-512 and SHA3-256 in hex and base64',()=>{
  for(const algorithm of ['sha256','sha512','sha3-256'])for(const encoding of ['hex','base64']){
    const report=repeatReportFixture({algorithm,encoding});
    // The saved value deliberately differs from the fixture's timestamps and counts.
    report.repeatAnalysis.effectiveFrameRate=encoding==='hex'
      ?{method:'adjacent-exact-presentation-span/v1',fps:12.5}
      :{method:'adjacent-exact-presentation-span/v1',fps:null,reason:'invalid-last-duration'};
    const wire=save(report);
    const imported=read(wire).results[0].report;
    assert.deepEqual(imported,report);assert.deepEqual(wire.requires,['frame-digest/1','repeat/2']);
    // Re-export one numeric and one unavailable result through the common serializer.
    if(algorithm==='sha256')assert.deepEqual(read(save(imported)).results[0].report,report);
    const r=wire.results[0].report.repeatAnalysis;assert.equal(r.constant.segments.count,1);
    assert.equal(r.frames.columns.includes('fingerprint'),false);assert.equal(r.frames.columns.includes('sha256'),false);
    assert.equal(report.repeatAnalysis.exact.duplicates,3);assert.equal(report.repeatAnalysis.frames[3].equalPrevious,false);
  }
});

test('[portable-repeat] unknown declared digests are preserved as data while unsupported required capabilities fail closed',()=>{
  const report=repeatReportFixture({algorithm:'sha256'}),r=report.repeatAnalysis;
  r.fingerprint.algorithm='example/future-256';r.fingerprint.parameters={seed:'18446744073709551615',variant:'reference-a'};
  r.extensions={example:{display:'preserve only'}};
  report.extensions={example:{note:'original source',values:[1,null,'text']}};report.requires=['frame-digest/1'];
  const wire=save(report);
  assert.deepEqual(read(wire).results[0].report,report);
  const exported=makePortable({...read(wire),applicationVersion:'next'});assert.deepEqual(exported.results,wire.results);
  assert.throws(()=>read({...wire,requires:['example/future-validation/9']}),/必需能力/);
  assert.throws(()=>save(report,{requires:['example/future-validation/9']}),/必需能力/);
});

test('[portable-repeat] a generic profile rejects mismatched lengths mixed fields wrong inputs and malformed encodings',()=>{
  const report=repeatReportFixture({algorithm:'sha256'});
  const wire=save(report),method='adjacent-exact-presentation-span/v1';
  for(const invalid of [null,[],{method},{method,fps:'12.5'},{method,fps:0},{method,fps:-1},{method,fps:null},
    {method,fps:null,reason:'unknown'},{method,fps:12.5,reason:'missing-pts'},{method,fps:12.5,duplicateCount:1},
    {method:'adjacent-exact-presentation-span/v2',fps:12.5}]){
    const broken=structuredClone(wire);broken.results[0].report.repeatAnalysis.effectiveFrameRate=invalid;
    assert.throws(()=>read(broken),/有效帧率/);
  }
  for(const damage of [r=>r.fingerprint.version=2,r=>r.fingerprint.bits=128,r=>r.fingerprint.parameters={seed:1},r=>r.fingerprint.input='scaled-rgb',r=>r.algorithm='FFmpeg/rawvideo/framehash/SHA256',r=>r.frames[0].sha256=r.frames[0].digest,r=>r.frames[0].digest=r.frames[0].digest.toUpperCase(),r=>r.frames[0].digest=r.frames[0].digest.slice(1),r=>r.frames[0].equalPrevious=true,r=>r.configurationVersion=3]){
    const broken=structuredClone(report);damage(broken.repeatAnalysis);assert.throws(()=>save(broken));
  }
  const base64=repeatReportFixture({algorithm:'sha256',encoding:'base64'});
  const canonical=base64.repeatAnalysis.frames[0].digest,alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',nonzeroPadBits=canonical.slice(0,-2)+alphabet[alphabet.indexOf(canonical.at(-2))+1]+'=';
  for(const digest of ['A'.repeat(44),canonical.replace(/=+$/,''),'!'.repeat(44),nonzeroPadBits]){
    const broken=structuredClone(base64);broken.repeatAnalysis.frames[0].digest=digest;assert.throws(()=>save(broken));
  }
});

test('[portable-repeat] equal frames require matching digests but a digest collision does not override direct comparison',()=>{
  const report=repeatReportFixture({algorithm:'sha256'}),broken=structuredClone(report);
  broken.repeatAnalysis.frames[1].digest='f'.repeat(64);assert.throws(()=>save(broken),/摘要不一致/);
  // Protocol collision boundary only, not a claimed SHA collision or media measurement.
  report.repeatAnalysis.fingerprint.algorithm='example/collision-control';for(const f of report.repeatAnalysis.frames)f.digest='0'.repeat(64);
  const restored=read(save(report)).results[0].report;assert.equal(restored.repeatAnalysis.exact.duplicates,3);assert.equal(restored.repeatAnalysis.frames[3].equalPrevious,false);
});

test('[portable-repeat] constant interval tables and integer evidence cannot be dropped or silently changed',()=>{
  const wire=save(repeatReportFixture({algorithm:'sha512'}));
  for(const damage of [r=>r.constant.segments.count++,r=>delete r.differenceSummary,r=>r.exact.duplicates++,r=>r.differenceConfiguration.fields.reverse(),r=>delete r.source.contentSha256]){
    const broken=structuredClone(wire);damage(broken.results[0].report.repeatAnalysis);assert.throws(()=>read(broken));
  }
});

test('[portable-repeat] generic execution identities allow extra roles without removing source and base tool evidence',()=>{
  const report=repeatReportFixture({algorithm:'sha256'});report.repeatAnalysis.tools.push({role:'gpu-kernel',path:'protocol-fixture/kernel',sha256:'2'.repeat(64)});
  assert.deepEqual(read(save(report)).results[0].report,report);
  for(const damage of [r=>r.tools.push(r.tools[0]),r=>r.tools.shift()]){const broken=structuredClone(report);damage(broken.repeatAnalysis);assert.throws(()=>save(broken),/工具身份/);}
});

test('[portable-repeat] optional metadata rejects values that JSON would lose and enforces a bounded structure',()=>{
  const report=repeatReportFixture();
  const cycle={};cycle.self=cycle;
  const accessor={};Object.defineProperty(accessor,'value',{enumerable:true,get(){throw Error('must not execute');}});
  const hidden=[];Object.defineProperty(hidden,'lost',{value:1});
  class CustomArray extends Array{toJSON(){throw Error('must not execute');}}
  const cases=[{value:undefined},{value:NaN},{value:1n},{value:new Date()},cycle,{value:Array(2)},{value:hidden},{value:new CustomArray(1)},accessor,JSON.parse('{"__proto__":1}')];
  for(const extensions of cases)assert.throws(()=>save({...report,extensions}));
  let deep={};for(let i=0;i<18;i++)deep={child:deep};assert.throws(()=>save({...report,extensions:deep}),/预算/);
  const unknown=save(report);unknown.requires=['repeat/2','repeat/2'];assert.throws(()=>read(unknown),/必需能力/);
});
