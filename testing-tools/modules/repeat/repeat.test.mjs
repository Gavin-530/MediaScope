import {workRoot} from '../../helpers/workspace.mjs';
import {before} from 'node:test';
import {projectTest} from '../../helpers/case-test.mjs';
const test=projectTest(import.meta.url);
import assert from '../../helpers/assert.mjs';
import {mkdir,mkdtemp,writeFile,readFile,appendFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {FF,FP,run,probe} from '../../helpers/subject.mjs';
import {analyzeRepeats,repeatPreview,verifyRepeatPadding} from '../../helpers/subject.mjs';
import {repeatFrameFormat,repeatExactSummary,repeatTimeline,classifyRepeatCadence,measureEffectiveFrameRate,measureApproximateEffectiveFrameRate,validateRepeatAnalysis} from '../../../public/repeat-model.js';
import {NativeSampleComparison} from '../../../repeat-samples.mjs';
import {repeatRateCardsHTML} from '../../../public/repeat-view.js';
import {makePortable,parsePortable} from '../../../public/portable.js';
import {oracleComponents,oracleDifference} from './tools/repeat-oracle.mjs';
import {fixtures} from '../../helpers/fixtures.mjs';

const root=workRoot;let dir;
before(async()=>{await mkdir(root,{recursive:true});dir=await mkdtemp(path.join(root,'repeat-analysis-'));});
const digest=b=>createHash('sha256').update(b).digest('hex');
// This independent byte generator does not import the product's format descriptor.
function fixture(format){
  const fullRange=format==='yuvj420p';
  const [width,height]=fullRange?[36,34]:[257,257];let depth=8,word=1,endian='le',shift=0,counts,alpha=false;
  let m;
  if(fullRange){
    const luma=width*height;counts=[luma,luma/4,luma/4];
  }else if((m=/^yuv(a)?(420|422|444)p(?:(9|10|12|14|16)(le|be))?$/.exec(format))){
    depth=Number(m[3]??8);endian=m[4]??'le';alpha=!!m[1];
    const cw=m[2]==='444'?width:129,ch=m[2]==='420'?129:height;counts=[width*height,cw*ch,cw*ch];if(alpha)counts.push(width*height);
  }else if((m=/^gbr(a)?p(?:(9|10|12|14|16)(le|be))?$/.exec(format))){
    depth=Number(m[2]??8);endian=m[3]??'le';alpha=!!m[1];counts=Array(alpha?4:3).fill(width*height);
  }else if((m=/^gray(?:(9|10|12|14|16)(le|be))?$/.exec(format))){depth=Number(m[1]??8);endian=m[2]??'le';counts=[width*height];}
  else if(['rgb24','bgr24','rgba','bgra','argb','abgr'].includes(format)){alpha=format.length===4;counts=[width*height*(alpha?4:3)];}
  else if(['nv12','nv21'].includes(format)){counts=[width*height,129*129*2];}
  else throw Error('Unknown independent fixture');
  word=depth>8?2:1;
  const count=counts.reduce((a,b)=>a+b,0),a=Buffer.alloc(count*word),maximum=2**depth;
  for(let i=0;i<count;i++){const value=(i%maximum)*2**shift;if(word===1)a[i]=value;else if(endian==='le')a.writeUInt16LE(value,i*2);else a.writeUInt16BE(value,i*2);}
  const versions=[a];
  // Every plane's top-left sample, last edge, and alpha are changed separately by one LSB.
  const positions=[];let offset=0;for(const n of counts){positions.push(offset);offset+=n;}
  if(alpha&&format==='rgba')positions.push(3);
  positions.push(count-1);
  for(const position of positions){const b=Buffer.from(a),byte=position*word+(endian==='be'&&word===2?1:0);b[byte]^=1;versions.push(b);}
  const frames=versions.flatMap(b=>[b,b]);
  return {format,width,height,word,depth,counts,frames,expected:frames.map((b,i)=>i>0&&b.equals(frames[i-1]))};
}
async function media(c,name=c.format,extra=[]){
  // Lossless HEVC preserves the sample values and carries the full-range flag.
  const fullRange=c.format==='yuvj420p';
  const raw=path.join(dir,name+'.raw'),file=path.join(dir,name+(fullRange?'.mp4':'.nut')),ctx={commands:[]};
  const encoding=fullRange
    ?['-c:v','libx265','-x265-params','lossless=1:pools=1:frame-threads=1:log-level=error','-pix_fmt','+yuvj420p','-color_range','pc','-video_track_timescale','24000']
    :['-c:v','rawvideo','-threads:v','1'];
  await writeFile(raw,Buffer.concat(c.frames));
  await run(FF,['-v','error','-y','-noauto_conversion_filters','-f','rawvideo','-pixel_format',c.format,'-video_size',`${c.width}x${c.height}`,'-framerate','24','-i',raw,...extra,'-fps_mode','passthrough',...encoding,file],ctx);
  const info=await probe(file,ctx),stream=info.raw.streams[0];assert.equal(stream.pix_fmt,c.format,'fixture must really decode in the requested format');
  return {file,info,stream,ctx};
}

test('[repeat-analysis] changing color metadata preserves native samples, freeze history and preview frame numbering',{timeout:60000},async()=>{
  // One valid stream contains successive coded sequences with equal integer
  // samples but changed VUI. These are controlled inputs, not codec FATE vectors.
  const width=32,height=32,count=72,half=count/2,a=Buffer.alloc(width*height*3);
  for(let i=0;i<width*height;i++)a.writeUInt16LE(64,i*2);
  for(let i=width*height;i<width*height*3/2;i++)a.writeUInt16LE(512,i*2);
  const raw=path.join(dir,'metadata-source.raw');await writeFile(raw,Buffer.concat(Array(half).fill(a)));
  const cases=[];
  for(const change of [
    {name:'range',first:['tv','bt709','bt709','bt709'],second:['pc','bt709','bt709','bt709'],changedField:0},
    {name:'matrix',first:['tv','bt709','bt709','bt709'],second:['tv','smpte170m','bt709','bt709'],changedField:1},
    {name:'transfer',first:['tv','bt709','bt709','bt709'],second:['tv','bt709','smpte2084','bt2020'],changedField:2},
  ]){
    const commands=[],parts=[];
    for(const [index,[range,matrix,trc,primaries]]of [change.first,change.second].entries()){
      const file=path.join(dir,`metadata-${change.name}-${index}.h264`);
      await run(FF,['-v','error','-y','-noauto_conversion_filters','-f','rawvideo','-pixel_format','yuv420p10le','-video_size',`${width}x${height}`,'-framerate','24','-i',raw,
        '-vf',`setparams=range=${range}:colorspace=${matrix}:color_trc=${trc}:color_primaries=${primaries}`,
        '-c:v','libx264','-preset','ultrafast','-qp','0','-g','1','-bf','0','-color_range',range,'-colorspace',matrix,'-color_trc',trc,'-color_primaries',primaries,'-f','h264',file],{commands});
      parts.push(await readFile(file));
    }
    const elementary=path.join(dir,`metadata-${change.name}.h264`),file=path.join(dir,`metadata-${change.name}.nut`);await writeFile(elementary,Buffer.concat(parts));
    await run(FF,['-v','error','-y','-fflags','+genpts','-r','24','-i',elementary,'-c:v','copy',file],{commands});
    const stream=(await probe(file,{commands})).raw.streams[0],r=await analyzeRepeats(file,stream,{commands},{freeze:true});
    assert.equal(r.status,'complete');assert.equal(r.frames.length,count);assert.equal(r.source.pixelFormat,'yuv420p10le');
    assert.deepEqual(r.frames.map(f=>f.sha256),Array(count).fill(digest(a)),change.name+' must not normalize sample values when a VUI tag changes');
    assert.deepEqual(r.frames.map(f=>f.equalPrevious),[null,...Array(count-1).fill(true)]);
    assert.equal(new Set(r.frames.map(f=>f.interpretation[change.changedField])).size,2);
    assert.equal(r.exact.runs.length,1);assert.equal(r.constant.segments.length,1);assert.equal(r.freeze.status,'complete');
    assert.deepEqual(r.freeze.events.map(({kind,value,frame})=>({kind,value,frame})),[{kind:'start',value:'0',frame:48}],'metadata change must not reset sustained-freeze history');
    const preview=await repeatPreview({file,signature:r.source.signature,contentSha256:r.source.contentSha256,stream:0,frame:half+1,hashes:[digest(a),digest(a)]},{commands});
    assert.equal(preview.images.length,2);assert.deepEqual(preview.images.map(i=>i.frame),[half,half+1]);
    cases.push({change,expectedSampleSha256:digest(a),expectedLuma:64,expectedChroma:512,result:r,preview:preview.images.map(({image,...i})=>({...i,pngSha256:digest(Buffer.from(image.split(',')[1],'base64'))})),commands});
  }
  await writeFile(path.join(dir,'metadata-preservation.json'),JSON.stringify({outcome:'passed',scope:'Three changing-VUI controls; original integer samples, temporal state and frame indices. Not physical display equivalence.',cases}));
});

test('[repeat-analysis] real midstream dimensions or pixel layout changes are rejected before native comparison',async()=>{
  const cases=[];
  for(const change of [{name:'dimensions',nextWidth:48,nextDepth:8},{name:'pixel-format',nextWidth:32,nextDepth:10}]){
    const parts=[],commands=[];
    for(const [index,width,depth]of [[0,32,8],[1,change.nextWidth,change.nextDepth]]){
      const bytes=depth===8?1:2,raw=path.join(dir,`layout-${change.name}-${index}.raw`),file=raw+'.h264',data=Buffer.alloc(width*32*3/2*bytes);
      for(let i=0;i<width*32*3/2;i++){const v=i<width*32?16:128;if(bytes===1)data[i]=v;else data.writeUInt16LE(v*4,i*2);}
      await writeFile(raw,Buffer.concat([data,data]));
      await run(FF,['-v','error','-y','-noauto_conversion_filters','-f','rawvideo','-pixel_format',depth===8?'yuv420p':'yuv420p10le','-video_size',`${width}x32`,'-framerate','24','-i',raw,'-c:v','libx264','-preset','ultrafast','-qp','0','-g','1','-bf','0','-f','h264',file],{commands});parts.push(await readFile(file));
    }
    const file=path.join(dir,'layout-'+change.name+'.h264');await writeFile(file,Buffer.concat(parts));
    const observed=JSON.parse(await run(FP,['-v','error','-show_frames','-show_entries','frame=width,height,pix_fmt','-of','json',file],{commands})).frames;
    assert.equal(observed.length,4);assert.equal(new Set(observed.map(f=>change.name==='dimensions'?f.width:f.pix_fmt)).size,2);
    const stream=(await probe(file,{commands})).raw.streams[0],analysisCommands=[];
    await assert.rejects(analyzeRepeats(file,stream,{commands:analysisCommands}),/帧间尺寸或像素格式改变/);
    assert.ok(!analysisCommands.some(c=>c.args.includes('framehash')),'no native comparison is started for a changing layout');
    cases.push({change,observed,commands,analysisCommands,nativeComparisonStarted:false});
  }
  await writeFile(path.join(dir,'layout-change-rejection.json'),JSON.stringify({outcome:'passed',cases}));
});

test('[repeat-analysis] native integer layouts preserve every plane, alpha, edge and LSB against independent known bytes',async()=>{
  const formats=['yuv420p','yuvj420p','yuv422p','yuv444p','yuva420p','yuva422p','yuva444p','gray','rgb24','bgr24','rgba','bgra','argb','abgr','gbrp','gbrap','nv12','nv21'];
  for(const sampling of ['420','422','444'])for(const depth of [9,10,12,14,16])for(const endian of ['le','be'])formats.push(`yuv${sampling}p${depth}${endian}`);
  for(const sampling of ['420','422','444'])for(const depth of [9,10,16,...(sampling==='420'?[]:[12])])for(const endian of ['le','be'])formats.push(`yuva${sampling}p${depth}${endian}`);
  for(const depth of [9,10,12,14,16])for(const endian of ['le','be'])formats.push(`gbrp${depth}${endian}`,`gray${depth}${endian}`);
  for(const depth of [10,12,14,16])for(const endian of ['le','be'])formats.push(`gbrap${depth}${endian}`);
  const cases=[];
  for(const format of formats){
    const fullRange=format==='yuvj420p',c=fixture(format),{file,info,stream,ctx}=await media(c);
    const result=await analyzeRepeats(file,stream,ctx,{freeze:fullRange,approximateFrameRate:fullRange});
    assert.equal(result.status,'complete');assert.equal(result.sampleFormat.bytes,c.frames[0].length);
    assert.equal(result.sampleFormat.pixelFormat,format);
    assert.deepEqual(result.frames.map(f=>f.sha256),c.frames.map(digest));
    const oracle=oracleComponents(format,c.width,c.height);
    assert.equal(result.configurationVersion,2);
    assert.deepEqual(result.frames.map(f=>f.equalPrevious),c.expected.map((v,i)=>i?v:null));
    for(let i=1;i<c.frames.length;i++)assert.deepEqual(result.frames[i].difference,c.expected[i]?null:oracleDifference(c.frames[i-1],c.frames[i],oracle),format+' frame '+i);
    assert.deepEqual(result.frames.map((f,i)=>i>0&&f.sha256===result.frames[i-1].sha256),c.expected);
    assert.equal(result.exact.duplicates,c.frames.length/2);assert.equal(result.exact.comparisons,c.frames.length-1);
    assert.equal(result.exact.runs.length,c.frames.length/2);assert.ok(result.exact.runs.every(r=>r.extraFrames===1&&r.frameCount===2));
    assert.equal(result.timeline.status,'complete');assert.equal(result.freeze.status,fullRange?'unsupported':'not-requested');
    if(fullRange){
      assert.equal(stream.codec_name,'hevc');assert.equal(stream.color_range,'pc');
      assert.equal(result.source.pixelFormat,format);
      assert.ok(result.frames.every(frame=>frame.interpretation[0]==='pc'));
      assert.equal(result.timeBase,'1/24000');
      assert.deepEqual(result.frames.map(f=>[f.pts,f.duration]),c.frames.map((_,i)=>[String(i*1000),'1000']));
      assert.equal(classifyRepeatCadence(result.frames,result.timeline),'cfr');
      assert.equal(result.effectiveFrameRate.fps,12);
      assert.equal(result.approximateEffectiveFrameRate.noise,0.001);
      assert.equal(result.approximateEffectiveFrameRate.duplicateFrames,c.frames.length-1);
      assert.equal(result.approximateEffectiveFrameRate.fps,24/c.frames.length);
      const report={...info,createdAt:'2026-01-01T00:00:00Z',producer:{applicationVersion:'fixture'},type:'analyze',
        stream:stream.index,analysisTargets:{frames:false,bitrate:false,complexity:false,repeat:true},repeatAnalysis:result};
      const portable=makePortable({results:[{entryId:'full-range-control',report}],applicationVersion:'fixture'});
      const restored=parsePortable(JSON.stringify(portable)).results[0].report;
      assert.deepEqual(restored,report);
      const wrongFormat=structuredClone(portable);
      wrongFormat.results[0].report.repeatAnalysis.source.pixelFormat='yuv420p';
      assert.throws(()=>parsePortable(JSON.stringify(wrongFormat)),/轨道\/格式/);
      const hashes=c.frames.slice(1,3).map(digest);
      const preview=await repeatPreview({file,signature:restored.repeatAnalysis.source.signature,
        contentSha256:restored.repeatAnalysis.source.contentSha256,stream:stream.index,frame:2,hashes},ctx);
      assert.deepEqual(preview.images.map(({frame,sha256})=>[frame,sha256]),[[1,hashes[0]],[2,hashes[1]]]);
      assert.ok(preview.images.every(({image})=>image.startsWith('data:image/png;base64,iVBOR')));
    }
    cases.push({format,expectedHashes:c.frames.map(digest),expectedMask:c.expected,result,commands:ctx.commands});
  }
  await writeFile(path.join(dir,'native-layouts.json'),JSON.stringify({outcome:'passed',cases}));
});

test('[repeat-analysis] original PTS, offset and VFR holds agree with separate FFprobe integer evidence',async()=>{
  const c=fixture('yuv420p');c.frames=c.frames.slice(0,8);
  const {file,stream,ctx}=await media(c,'vfr',['-vf',"setpts='(N+floor(N/3))/(24*TB)+3600/TB'"]);
  const official=JSON.parse(await run(FP,['-v','error','-select_streams','0','-show_frames','-show_entries','frame=pts,best_effort_timestamp,duration','-of','json',file],ctx));
  const r=await analyzeRepeats(file,stream,ctx);
  assert.equal(Object.hasOwn(r,'approximateEffectiveFrameRate'),false);
  assert.deepEqual(r.frames.map(f=>f.pts),official.frames.map(f=>String(f.pts)));
  assert.ok(BigInt(r.frames[0].pts)>0n);assert.equal(r.timeline.intervals.length,2);assert.equal(r.timeline.grids[0].status,'incompatible');
  const intervalCounts=new Map();for(let i=1;i<official.frames.length;i++){const d=String(BigInt(official.frames[i].pts)-BigInt(official.frames[i-1].pts));intervalCounts.set(d,(intervalCounts.get(d)??0)+1);}
  assert.deepEqual(r.timeline.intervals,[...intervalCounts].sort((a,b)=>Number(a[0])-Number(b[0])).map(([ticks,count])=>({ticks,count})));
  assert.ok(r.timeline.longestIntervals.length>0);assert.equal(r.timeline.longestIntervals[0].frame,2);assert.equal(r.timeline.longestIntervals[1].frame,5);
  assert.match(repeatRateCardsHTML(r),/id="repeat-original-cadence"[^>]*>VFR</);

  // Two distinct source timestamps within one nominal output frame period.
  const closePts=path.join(dir,'close-pts.mkv');
  await run(FF,['-v','error','-y','-f','rawvideo','-pixel_format',c.format,'-video_size',`${c.width}x${c.height}`,'-framerate','25','-i',path.join(dir,'vfr.raw'),
    '-vf',"settb=1/1000,setpts='200+if(between(N,3,4),120+N-3,40*N)'",'-fps_mode','passthrough','-enc_time_base','filter','-c:v','ffv1',closePts],ctx);
  const closeStream=(await probe(closePts,ctx)).raw.streams[0];
  const close=await analyzeRepeats(closePts,closeStream,ctx,{freeze:true});
  assert.equal(close.timeBase,'1/1000');
  assert.deepEqual(close.frames.map(f=>f.pts),['200','240','280','320','321','400','440','480']);
  assert.deepEqual(close.frames.map(f=>f.sha256),c.frames.map(digest));
  assert.equal(close.timeline.status,'complete');
  assert.equal(close.freeze.status,'complete',close.freeze.reason);
  // Four picture updates over 320 ms, including the 79 ms hold and final 40 ms frame.
  assert.equal(close.effectiveFrameRate.fps,12.5);
  const hashes=c.frames.slice(3,5).map(digest);
  const preview=await repeatPreview({file:closePts,signature:close.source.signature,stream:closeStream.index,frame:4,hashes},ctx);
  assert.deepEqual(preview.images.map(i=>i.sha256),hashes);
  const effectiveRateControls=[];
  // BT.1866 Annex 4 and P.930 Appendix I: known recurring holds, generated losslessly.
  for(const {fps,repetitions,expected} of [{fps:25,repetitions:2,expected:12.5},{fps:30,repetitions:3,expected:10}]){
    const frameCount=fps*2,raw=path.join(dir,`effective-rate-${fps}.raw`),video=path.join(dir,`effective-rate-${fps}.nut`);
    await writeFile(raw,Buffer.concat(Array.from({length:frameCount},(_,i)=>Buffer.alloc(16*16,Math.floor(i/repetitions)))));
    await run(FF,['-v','error','-y','-f','rawvideo','-pixel_format','gray','-video_size','16x16','-framerate',String(fps),'-i',raw,'-c:v','rawvideo','-threads:v','1',video],ctx);
    const control=await analyzeRepeats(video,(await probe(video,ctx)).raw.streams[0],ctx);
    assert.equal(control.exact.frames,frameCount);
    assert.equal(control.exact.duplicates,frameCount-frameCount/repetitions);
    // The first eight frames of the pairwise control reproduce the PVS pattern
    // in BT.1908-0 Fig. 15. Frame numbering in the figure starts at one.
    if(repetitions===2){
      const repeated=control.frames.slice(0,8).filter(frame=>frame.equalPrevious).map(frame=>frame.frame+1);
      assert.deepEqual(repeated,[2,4,6,8]);
    }
    assert.equal(control.effectiveFrameRate.fps,expected);
    assert.match(repeatRateCardsHTML(control),/id="repeat-original-cadence"[^>]*>CFR</);
    assert.equal(control.nonAdjacentFingerprintRuns,0);
    assert.equal(control.duplicateFingerprintFrames,control.exact.duplicates);
    effectiveRateControls.push({fps,repetitions,expected,report:control});
  }
  // FFmpeg n8.1.3 tests/fate/mov.mak, fate-mov-vfr. The official MD5 is for the MOV bytes.
  const mov=path.join(dir,'fate-mov-vfr.mov');
  await run(FF,['-v','error','-y','-filter_complex','testsrc=size=2x2:duration=1,setpts=N*N:strip_fps=1',
    '-c','rawvideo','-fflags','+bitexact','-f','mov',mov],ctx);
  const bytes=await readFile(mov),md5=createHash('md5').update(bytes).digest('hex');
  assert.equal(md5,'1558b4a9398d8635783c93f84eb5a60d');
  const movResult=await analyzeRepeats(mov,(await probe(mov,ctx)).raw.streams[0],ctx);
  assert.equal(movResult.status,'complete',movResult.reason);
  assert.equal(classifyRepeatCadence(movResult.frames,movResult.timeline),'vfr');
  const [n,d]=movResult.timeBase.split('/').map(BigInt);
  const pts=movResult.frames.map(frame=>frame.pts);
  // The FATE recipe starts from the 25 fps testsrc clock and sets each PTS to N*N.
  for(const [i,ticks] of pts.entries())assert.equal(BigInt(ticks)*n*25n,BigInt(i)**2n*d);
  const fateMov={bytes:bytes.length,sha256:digest(bytes),md5,pts,timeBase:movResult.timeBase};
  await writeFile(path.join(dir,'timestamps.json'),JSON.stringify({outcome:'passed',official,result:r,closePts:close,effectiveRateControls,fateMov,commands:ctx.commands}));
});

test('[repeat-analysis] full-clip SHA-256 duplicates and recurrences agree with the locked FFmpeg FATE tpad reference',async()=>{
  const prefix='repeat/ffmpeg-n8.1.3/',ctx={commands:[]};
  const inputs=await fixtures.readMany([prefix+'tests/fate/filter-video.mak',prefix+'tests/ref/fate/filter-tpad-add']);
  const definition=inputs.get(prefix+'tests/fate/filter-video.mak').toString('utf8');
  assert.ok(definition.includes('fate-filter-tpad-add:   CMD = framecrc -lavfi testsrc2=d=1:r=2,tpad=start=1:stop=3:color=gray'));
  const canonical=text=>text.replace(/\r\n/g,'\n').trimEnd()+'\n';
  const reference=canonical(inputs.get(prefix+'tests/ref/fate/filter-tpad-add').toString('utf8'));
  const filter='testsrc2=d=1:r=2,tpad=start=1:stop=3:color=gray';
  const actual=canonical(await run(FF,['-v','error','-f','lavfi','-i',filter,'-bitexact','-c:v','rawvideo','-threads:v','1','-f','framecrc','-'],ctx));
  assert.equal(actual,reference);
  const file=path.join(dir,'fate-tpad.nut'),raw=path.join(dir,'fate-tpad.raw');
  await run(FF,['-v','error','-y','-noauto_conversion_filters','-f','lavfi','-i',filter,'-c:v','rawvideo','-threads:v','1','-fps_mode','passthrough',file],ctx);
  const mediaReference=canonical(await run(FF,['-v','error','-i',file,'-bitexact','-c:v','rawvideo','-threads:v','1','-f','framecrc','-'],ctx));
  assert.equal(mediaReference,reference);
  await run(FF,['-v','error','-y','-noauto_conversion_filters','-i',file,'-c:v','rawvideo','-threads:v','1','-pix_fmt','+yuv420p','-f','rawvideo',raw],ctx);
  const samples=await readFile(raw),rows=reference.trim().split('\n').filter(line=>!line.startsWith('#')).map(line=>line.split(',').map(part=>part.trim()));
  assert.equal(rows.length,6);
  const frameBytes=Number(rows[0][4]);
  assert.equal(samples.length,rows.length*frameBytes);
  const frames=rows.map((_,i)=>samples.subarray(i*frameBytes,(i+1)*frameBytes));
  // All earlier frames are compared directly. No product hash table or counting helper
  // supplies the expected result, and every equality is checked against the upstream CRC pattern.
  const firstMatches=frames.map((frame,i)=>{
    let first=i;
    for(let j=0;j<i;j++){
      const equal=Buffer.compare(frame,frames[j])===0;
      assert.equal(equal,rows[i][5]===rows[j][5]);
      if(equal&&first===i)first=j;
    }
    return first;
  });
  assert.deepEqual(firstMatches,[0,1,2,0,0,0]);
  const stream=(await probe(file,ctx)).raw.streams[0];
  const result=await analyzeRepeats(file,stream,ctx,{exactFrameRate:true,approximateFrameRate:true});
  assert.equal(result.status,'complete');
  assert.deepEqual(result.frames.map(frame=>frame.sha256),frames.map(digest));
  assert.deepEqual(result.frames.map(frame=>frame.equalPrevious),[null,false,false,false,true,true]);
  assert.equal(result.duplicateFingerprintFrames,3);
  assert.equal(result.exact.duplicates,2);
  assert.equal(result.nonAdjacentFingerprintRuns,1);
  assert.equal(result.effectiveFrameRate.fps,4/3);

  // The FATE reference proves the exact holds. Independently apply the
  // FFmpeg freezedetect threshold to the decoded adjacent 8-bit samples.
  const adjacentMeanDifferences=frames.slice(1).map((frame,i)=>{
    const previous=frames[i];
    let sad=0;
    for(let j=0;j<frame.length;j++)sad+=Math.abs(frame[j]-previous[j]);
    return sad/frame.length/256;
  });
  const {effectiveFrameRate,approximateEffectiveFrameRate,...evidence}=result;
  const duplicates=adjacentMeanDifferences.filter(difference=>difference<=0.001).length;
  assert.equal(approximateEffectiveFrameRate.noise,0.001);
  assert.equal(approximateEffectiveFrameRate.duplicateFrames,duplicates);
  assert.equal(approximateEffectiveFrameRate.fps,(rows.length-duplicates)/(rows.length/2));
  const allRatesOff=await analyzeRepeats(file,stream,ctx,{exactFrameRate:false,approximateFrameRate:false});
  assert.deepEqual(allRatesOff,evidence);

  // One changed sample per frame. Two pairwise SADs equal 0.001 * 125 * 256,
  // but the first and third frames differ by 64. The clip spans only 300 ms.
  const comparison=new NativeSampleComparison(repeatFrameFormat('gray',5,25));
  const boundaryFrames=[0,32,64,97].map((sample,i)=>{
    const bytes=Buffer.alloc(125);bytes[0]=sample;
    return {...comparison.push(bytes),pts:['100','150','250','350'][i],duration:'50'};
  });
  const boundaryRate=measureApproximateEffectiveFrameRate(boundaryFrames,'1/1000',
    repeatTimeline(boundaryFrames,'1/1000'),comparison.configuration);
  assert.equal(boundaryRate.duplicateFrames,2);
  assert.equal(boundaryRate.fps,20/3);
  await writeFile(path.join(dir,'non-adjacent-fingerprint.json'),JSON.stringify({
    outcome:'passed',upstreamCommit:'1041abdc962f4cc4f394aa8de9dc5236c0c3b9e7',upstreamCase:'fate-filter-tpad-add',
    reference,actual,mediaReference,firstMatches,result,adjacentMeanDifferences,boundaryRate,commands:ctx.commands,
  }));
});

test('[repeat-analysis] integer rational grid, missing PTS, one frame and open boundaries have explicit meanings',()=>{
  const frame=(pts,sha256='a')=>({pts,sha256,duration:null});
  const ntsc=Array.from({length:120},(_,i)=>frame(String(Math.round(i*1001/30))));
  const t=repeatTimeline(ntsc,'1/1000',['30000/1001']);assert.equal(t.grids[0].status,'compatible');assert.deepEqual(t.intervals.map(x=>x.ticks),['33','34']);
  assert.equal(repeatTimeline([frame('90071992547409930'),frame('90071992547410030')],'1/12000',['120/1']).grids[0].maxError.numerator,'0');
  assert.equal(repeatTimeline([frame(null),frame('1')],'1/24',['24/1']).status,'partial');
  assert.equal(repeatTimeline([frame('0'),frame('0')],'1/24',['24/1']).nonIncreasing,1);
  assert.equal(repeatTimeline([frame(null),frame(null)],'1/24',['24/1']).status,'unavailable');
  assert.equal(repeatExactSummary([frame('0')]).ratio,null);
  assert.deepEqual(repeatExactSummary([frame('0'),frame('1')]).runs[0],{startFrame:0,endFrame:1,frameCount:2,extraFrames:1,startPts:'0',endPts:null,endSource:'unknown'});
  assert.equal(repeatExactSummary([frame('0'),frame('1'),frame('8','b')]).runs[0].endPts,'8');
  assert.equal(repeatExactSummary([frame('0'),frame(null)]).runs[0].endPts,null);

  for(const [pts,timeBase,expected,label] of [
    // Apple QuickTime 30 fps example: a 600 Hz media timescale and a sample duration of 20 ticks.
    [[0,20,40],'1/600','cfr','CFR'],
    // Exact half-tick boundary with period 7.5 and origin 1.
    [[1,8,16,24,31,38],'1/1000','cfr-compatible','与 CFR 相容'],
    // The 42-tick interval requires period >= 41, while three 40-tick intervals need <= 40 + 1/3.
    [[0,40,80,120,162,202,242],'1/1000','vfr','VFR'],
    [[0,null,40],'1/600','undetermined','无法判定'],
    [[0,20,20],'1/600','undetermined','无法判定'],
    [[0,20,40],null,'undetermined','无法判定'],
    [[0,20],'1/600','undetermined','无法判定']
  ]){
    const frames=pts.map(value=>frame(value===null?null:String(value)));
    const timeline=repeatTimeline(frames,timeBase);
    const html=repeatRateCardsHTML({frames,timeBase,timeline});
    assert.equal(classifyRepeatCadence(frames,timeline),expected);
    assert.match(html,new RegExp(`id="repeat-original-cadence"[^>]*>${label}<`));
    if(expected==='cfr')assert.match(html,/<strong>无法计算<\/strong>/);
  }

  const measure=(pts,duration,timeBase='1/25',duplicates=0)=>{
    const frames=pts.map(value=>({pts:value,duration}));
    return measureEffectiveFrameRate(frames,timeBase,{frames:frames.length,duplicates},repeatTimeline(frames,timeBase));
  };
  assert.equal(measure(['-1'],'1').fps,25);
  assert.equal(measure(['-2','-1','0','1'],'1','1/25',1).fps,18.75);
  assert.equal(measure(['90071992547409930','90071992547409931'],'1','1001/30000').fps,30000/1001);
  for(const [result,reason] of [
    [measure(['0'],'1',null),'invalid-time-base'],
    [measure(['0',null,'2'],'1'),'missing-pts'],
    [measure(['0','0'],'1'),'non-increasing-pts'],
    [measure(['0','2','1'],'1'),'non-increasing-pts'],
    ...[null,'0','-1'].map(duration=>[measure(['0'],duration),'invalid-last-duration']),
  ]){
    assert.equal(result.fps,null);
    assert.equal(result.reason,reason);
  }
});

test('[repeat-analysis] P010 P012 P016 native raw paths match official hashes and reject non-sample bits without a container claim',async()=>{
  const cases=[];
  for(const depth of [10,12,16])for(const endian of ['le','be']){
    const format=`p0${depth}${endian}`,width=257,height=257,samples=width*height+129*129*2,shift=16-depth,a=Buffer.alloc(samples*2);
    for(let i=0;i<samples;i++){const value=(i%(2**depth))*2**shift;if(endian==='le')a.writeUInt16LE(value,i*2);else a.writeUInt16BE(value,i*2);}
    const changed=Buffer.from(a);changed[(samples-1)*2+(endian==='le'?0:1)]^=2**shift;
    const frames=[a,a,changed,changed],file=path.join(dir,format+'.raw');await writeFile(file,Buffer.concat(frames));
    const desc=repeatFrameFormat(format,width,height);assert.equal(desc.bytes,a.length);assert.equal(desc.samples,samples);assert.equal(desc.shift,shift);
    for(let offset=0;offset<a.length;offset+=65)verifyRepeatPadding(a.subarray(offset,offset+65),offset,desc);
    if(shift){const invalid=Buffer.from(a);invalid[endian==='le'?0:1]|=1;assert.throws(()=>verifyRepeatPadding(invalid,0,desc),/填充位/);if(endian==='be')assert.throws(()=>verifyRepeatPadding(invalid.subarray(1),1,desc),/填充位/);else assert.doesNotThrow(()=>verifyRepeatPadding(invalid.subarray(1),1,desc));}
    const ctx={commands:[]},official=await run(FF,['-v','error','-noauto_conversion_filters','-f','rawvideo','-pixel_format',format,'-video_size',`${width}x${height}`,'-framerate','24','-i',file,'-c:v','rawvideo','-threads:v','1','-pix_fmt','+'+format,'-fps_mode','passthrough','-f','framehash','-hash','sha256','-'],ctx);
    const hashes=official.split(/\r?\n/).filter(l=>l&&!l.startsWith('#')).map(l=>l.split(',').at(-1).trim());assert.deepEqual(hashes,frames.map(digest));
    assert.equal(repeatExactSummary(hashes.map(sha256=>({sha256,pts:null,duration:null}))).duplicates,2);
    cases.push({format,width,height,samples,expected:frames.map(digest),official,commands:ctx.commands,scope:'Explicit raw input. Auto-probed container carriage not certified by this case.'});
  }
  // An automatically probed rawvideo NUT can mislabel this format. Reject that
  // representation; do not present the raw-path test as successful file support.
  const file=path.join(dir,'mis-tagged-p010.nut');await run(FF,['-v','error','-y','-f','lavfi','-i','color=size=32x32:rate=1:duration=1,format=p010le','-c:v','rawvideo',file]);
  const stream=(await probe(file)).raw.streams[0];assert.equal(stream.pix_fmt,'rgb555le');const rejected=await analyzeRepeats(file,stream);assert.equal(rejected.status,'unsupported');
  await writeFile(path.join(dir,'semiplanar-raw.json'),JSON.stringify({outcome:'passed',cases,mislabelledContainer:{stream,result:rejected}}));
});

test('[repeat-analysis] missing source PTS never borrows generated framehash timestamps',async()=>{
  const file=path.join(dir,'missing.h264'),ctx={commands:[]};
  await run(FF,['-v','error','-y','-f','lavfi','-i','color=size=32x32:rate=24:duration=0.5','-c:v','libx264','-bf','0','-f','h264',file],ctx);
  const stream=(await probe(file,ctx)).raw.streams[0],r=await analyzeRepeats(file,stream,ctx,{freeze:true});
  assert.ok(r.frames.every(f=>f.pts===null));assert.ok(r.frames.every(f=>f.hashPts!==null));assert.equal(r.timeline.status,'unavailable');assert.equal(r.freeze.status,'unavailable');
  assert.deepEqual(r.effectiveFrameRate,{method:'adjacent-exact-presentation-span/v1',fps:null,reason:'missing-pts'});
  await writeFile(path.join(dir,'missing-pts.json'),JSON.stringify({outcome:'passed',result:r,commands:ctx.commands}));
});

test('[repeat-analysis] freezedetect metadata matches upstream events and preserves open EOF in native 8, 10, 12, 16-bit and alpha',async()=>{
  const cases=[];
  const formats=['yuv420p','yuv422p','yuv444p','gray','gbrp','gbrap','rgb24','bgr24','rgba','bgra','argb','abgr','nv12','nv21','yuva420p','yuva422p','yuva444p'];
  for(const depth of [9,10,12,14,16])for(const group of ['yuv420p','yuv422p','yuv444p','gray','gbrp'])formats.push(`${group}${depth}le`);
  for(const depth of [10,12,16])formats.push(`gbrap${depth}le`);
  for(const depth of [10,16])for(const group of ['yuva420p','yuva422p','yuva444p'])formats.push(`${group}${depth}le`);
  for(const format of formats){
    const c=fixture(format);c.frames=Array(73).fill(c.frames[0]);
    const {file,stream,ctx}=await media(c,'freeze-'+format),r=await analyzeRepeats(file,stream,ctx,{freeze:true});
    assert.equal(r.freeze.status,'complete',r.freeze.reason);assert.equal(r.freeze.events.length,1);assert.equal(r.freeze.events[0].kind,'start');assert.equal(r.freeze.events[0].frame,48);assert.equal(r.freeze.segments[0].end,null);
    let raw='';await run(FF,['-v','error','-copyts','-noauto_conversion_filters','-i',file,'-vf','freezedetect=n=0.001:d=2,metadata=mode=print:file=-','-fps_mode','passthrough','-f','null','-'],ctx,l=>{raw+=l+'\n';});
    assert.equal(r.freeze.events[0].value,/lavfi\.freezedetect\.freeze_start=(\S+)/.exec(raw)[1]);
    cases.push({format,upstream:raw,result:r,commands:ctx.commands});
  }
  await writeFile(path.join(dir,'freeze.json'),JSON.stringify({outcome:'passed',cases}));
});

test('[repeat-analysis] preview checks native hashes, changed files, report tampering and cancellation',async()=>{
  const c=fixture('rgba'),{file,stream,ctx}=await media(c,'preview'),r=await analyzeRepeats(file,stream,ctx);
  const input={file,signature:r.source.signature,stream:0,frame:1,hashes:r.frames.slice(0,2).map(f=>f.sha256)};
  const preview=await repeatPreview(input,ctx);assert.equal(preview.images.length,2);assert.ok(preview.images.every(i=>i.image.startsWith('data:image/png;base64,iVBOR')));
  assert.equal(preview.images[0].image,preview.images[1].image);
  await assert.rejects(()=>repeatPreview({...input,hashes:['0'.repeat(64),input.hashes[1]]},ctx),/指纹不一致/);
  const damaged=structuredClone(r);damaged.exact.duplicates++;assert.throws(()=>validateRepeatAnalysis(damaged,stream),/派生/);
  const cancelled=new AbortController();cancelled.abort();await assert.rejects(()=>analyzeRepeats(file,stream,{signal:cancelled.signal}),/取消/);
  await appendFile(file,Buffer.from([0]));await assert.rejects(()=>repeatPreview(input,ctx),/发生变化/);
  await writeFile(path.join(dir,'preview.json'),JSON.stringify({outcome:'passed',images:preview.images.map(({image,...i})=>({...i,pngSha256:digest(Buffer.from(image.split(',')[1],'base64'))})),result:r,commands:ctx.commands}));
});

test('[repeat-analysis] closed and open freeze events reproduce upstream strings, event frames and durations',async()=>{
  const c=fixture('yuv420p'),black=Buffer.concat([Buffer.alloc(c.counts[0],16),Buffer.alloc(c.counts[1]+c.counts[2],128)]),white=Buffer.from(black);white.fill(235,0,c.counts[0]);
  c.frames=[...Array(60).fill(black),...Array(24).fill(white),...Array(60).fill(black)];
  const {file,stream,ctx}=await media(c,'closed-freeze'),r=await analyzeRepeats(file,stream,ctx,{freeze:true});
  assert.equal(r.freeze.status,'complete',r.freeze.reason);
  assert.deepEqual(r.freeze.events.map(e=>e.kind),['start','duration','end','start']);
  assert.deepEqual(r.freeze.segments.map(({start,end,duration})=>({start,end,duration})),[{start:'0',end:'2.5',duration:'2.5'},{start:'3.5',end:null,duration:null}]);
  let frame=null,pts=null;const official=[];
  await run(FF,['-v','error','-copyts','-noauto_conversion_filters','-i',file,'-vf','freezedetect=n=-60dB:d=2,metadata=mode=print:file=-','-fps_mode','passthrough','-f','null','-'],ctx,line=>{
    const header=/^frame:(\d+)\s+pts:(-?\d+)/.exec(line);if(header){frame=+header[1];pts=header[2];}
    const event=/^lavfi\.freezedetect\.freeze_(start|duration|end)=(\S+)/.exec(line);if(event)official.push({kind:event[1],value:event[2],frame,filterPts:pts});
  });
  assert.deepEqual(r.freeze.events,official);
  await writeFile(path.join(dir,'closed-freeze.json'),JSON.stringify({outcome:'passed',official,result:r,commands:ctx.commands}));
});

test('[repeat-analysis] bad padding, truncated decode, unsupported representation and mid-process cancel cannot succeed',async()=>{
  const c=fixture('yuv420p10le');for(const b of c.frames)b[1]|=128;
  const bad=await media(c,'bad-padding');await assert.rejects(()=>analyzeRepeats(bad.file,bad.stream,bad.ctx),/填充位/);
  const valid=await media(fixture('yuv420p'),'truncated'),bytes=await readFile(valid.file);await writeFile(valid.file,bytes.subarray(0,bytes.length-17000));
  await assert.rejects(()=>analyzeRepeats(valid.file,valid.stream,valid.ctx));
  const floating=path.join(dir,'float.mkv');await run(FF,['-v','error','-y','-f','lavfi','-i','nullsrc=size=32x32:rate=1:duration=1,format=grayf32le','-c:v','exr','-format','float','-gamma','1',floating]);
  const stream=(await probe(floating)).raw.streams[0];assert.equal(stream.pix_fmt,'grayf32le');const unsupported=await analyzeRepeats(floating,stream);
  assert.equal(unsupported.status,'unsupported');assert.equal(unsupported.frames,undefined);validateRepeatAnalysis(unsupported,stream);
  const file=path.join(dir,'cancel.mkv');await run(FF,['-v','error','-y','-f','lavfi','-i','color=size=1280x720:rate=120:duration=10','-c:v','libx264','-preset','ultrafast','-qp','0',file]);
  const s=(await probe(file)).raw.streams[0],controller=new AbortController();let scheduled=false;
  await assert.rejects(()=>analyzeRepeats(file,s,{signal:controller.signal,update:value=>{if(value.detail==='原始帧证据读取完成'){scheduled=true;setTimeout(()=>controller.abort(),50);}}}));
  assert.equal(scheduled,true);assert.equal(controller.signal.aborted,true);
  await writeFile(path.join(dir,'failure-boundaries.json'),JSON.stringify({outcome:'passed',unsupported,paddingCommands:bad.ctx.commands,truncatedCommands:valid.ctx.commands,cancelled:true}));
});
