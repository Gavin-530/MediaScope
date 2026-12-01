import {createBrowserScenario} from '../../helpers/browser-harness.mjs';
import {workPath} from '../../helpers/workspace.mjs';
import {readFixture} from '../../helpers/fixtures.mjs';
import {before,after} from 'node:test';
import {projectTest} from '../../helpers/case-test.mjs';
const test=projectTest(import.meta.url);
import assert from '../../helpers/assert.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright-core';
import {makeMedia} from '../../helpers/real-media.mjs';
import {waitForJob} from '../../helpers/server.mjs';
import {parsePortable,makePortable,reportFromPortable,portableFilename} from '../../../public/portable.js';
import {repeatReportFixture} from '../repeat/tools/repeat-report-fixture.mjs';
import {repeatExactSummary,repeatTimeline} from '../../../public/repeat-model.js';
import {requireFeature,supportedThemeModes} from '../../helpers/feature-policy.mjs';
import {propertyValue} from '../../../public/properties.js';
import {probe,FF,run} from '../../helpers/subject.mjs';
import {metadataSummary} from '../../helpers/subject.mjs';
import {legacyFrameSample} from '../media-info/tools/basic-properties.mjs';
import {formatBytes, byteEvidence, quantityScale, quantityNumber} from '../../../public/units.js';
import {analysisNotes,analysisNoticeGroups,unconfirmedSceneNote} from '../../../public/analysis-notes.js';
import {bitrateView} from '../../../public/bitrate-model.js';
import {sitiInputFixture} from '../siti/tools/siti-inputs.mjs';
import {sitiSceneSummary,SITI_COMPAT_PROFILE} from '../../../public/siti.js';
import {trialBdRate,rowLabel,metricLabels} from '../../../public/trial-model.js';


const root=workPath('browser');
let browser,media;
before(async()=>{
  media=await makeMedia(path.join(root,'media'));
  try{browser=await chromium.launch({headless:true,...(process.env.MEDIASCOPE_BROWSER_PATH?{executablePath:process.env.MEDIASCOPE_BROWSER_PATH}:{channel:'msedge'})})}
  catch(error){throw Error('TEST_INFRA: could not launch the installed browser: '+error.message,{cause:error})}
});
after(async()=>{await browser?.close()});

const scenario=createBrowserScenario({test,root,browser:()=>browser});
async function saveImportFixture(file,value){
  const content=value.format?{createdAt:value.createdAt,results:value.results,plans:value.plans,applicationVersion:value.producer.applicationVersion}:{results:[{entryId:'fixture',report:value}],applicationVersion:value.producer.applicationVersion};
  await writeFile(file,JSON.stringify(makePortable(content)));
}
async function importReport(page,file){
  await page.locator('#import-report').setInputFiles(file);
  // The async import handler clears the input only after rendering and polling finish.
  await page.waitForFunction(()=>document.querySelector('#import-report').value==='');
  await openComparisonPanels(page);
  const preview=page.locator('#inspect-details > .basic-info > .basic-info-body');
  if(await preview.count()&&await page.locator('#inspect-details > .section').count()===1&&!await preview.evaluate(el=>el.open))await preview.locator(':scope > summary').click();
}
async function openComparisonPanels(page){
  for(const mode of ['compare','trial']){
    if(!await page.locator('#'+mode+'-result').isVisible())continue;
    const panels=page.locator('#'+mode+'-details > .section > .report-section-body');
    for(const panel of await panels.all())if(!await panel.evaluate(el=>el.open))await panel.locator(':scope > summary').click();
  }
}
async function observeYAxis(page){
  // Observe actual canvas labels while forwarding every drawing call unchanged.
  await page.evaluate(()=>{
    const labels=new WeakMap(),proto=CanvasRenderingContext2D.prototype,
      scale=proto.scale,fillText=proto.fillText;
    window.testYAxisLabels=labels;
    proto.scale=function(...args){labels.set(this.canvas,[]);return scale.apply(this,args);};
    proto.fillText=function(text,...args){
      if(this.textAlign==='right')labels.get(this.canvas)?.push(String(text));
      return fillText.call(this,text,...args);
    };
  });
}
async function yAxisLabels(page,host){
  return page.locator(host+' canvas').evaluate(canvas=>window.testYAxisLabels.get(canvas));
}
async function setYBounds(page,host,lo,hi){
  const mode=page.locator(host+' [data-field="scale"]');
  if(await mode.inputValue()!=='manual')await mode.selectOption('manual');
  await page.locator(host+' [data-field="y-min"]').fill(String(lo));
  await page.locator(host+' [data-field="y-max"]').fill(String(hi));
  await page.locator(host+' [data-op="apply-y"]').click();
}
async function singleRow(locator,count){
  const boxes=await locator.evaluateAll(elements=>elements.map(el=>{const r=el.getBoundingClientRect();return {top:r.top,width:r.width};}));
  assert.equal(boxes.length,count);
  assert.ok(boxes.every(box=>box.width>0)&&Math.max(...boxes.map(box=>box.top))-Math.min(...boxes.map(box=>box.top))<1,'desktop items share one row');
}
scenario('[charts] zero references and hover guides match actual points and half-open intervals without changing ranges',async({page,dir})=>{
  // Declared mathematical chart inputs exercise the real renderer, not a media report.
  await page.evaluate(async()=>{
    const {plot}=await import('/charts.js'),host=document.createElement('section');
    host.id='guide-contract';host.style.cssText='width:661px;max-width:100%;';document.body.append(host);
    const proto=CanvasRenderingContext2D.prototype,scale=proto.scale,fillText=proto.fillText,labels=new WeakMap();
    window.testGuideLabels=labels;
    proto.scale=function(...args){labels.set(this.canvas,[]);return scale.apply(this,args);};
    proto.fillText=function(text,x,y,...args){
      labels.get(this.canvas)?.push({text:String(text),x,y,align:this.textAlign});
      return fillText.call(this,text,x,y,...args);
    };
    window.testDrawGuide=(data,options={})=>{
      window.testGuidePlot?.dispose();
      window.testGuideData=data;window.testGuideOriginal=JSON.stringify(data);
      window.testGuidePlot=plot(host,data,{unit:'测试量',...options});
    };
    window.testDrawGuide([[-1,2],[1,6],[3,4]]);
  });
  const host=page.locator('#guide-contract'),canvas=host.locator('canvas'),guide=host.locator('.plot-hover-line'),readout=host.locator('.chart-label');
  const axisLabels=()=>canvas.evaluate(canvas=>window.testGuideLabels.get(canvas).filter(p=>p.align==='center'&&Math.abs(p.y-(canvas.clientHeight-32))<.1));
  const move=async(value,y=40)=>{
    await canvas.scrollIntoViewIfNeeded();const box=await canvas.boundingBox();
    const a=Number(await host.locator('[data-field="from"]').inputValue()),b=Number(await host.locator('[data-field="to"]').inputValue());
    const x=76+(box.width-101)*(value-a)/(b-a);
    await page.mouse.move(box.x+x,box.y+y);return {box,x};
  };
  await canvas.scrollIntoViewIfNeeded();
  assert.equal(await guide.isVisible(),false,'the idle chart has no hover guide');
  const zeros=(await axisLabels()).filter(p=>p.text==='0'),box=await canvas.boundingBox();
  assert.equal(zeros.length,1,'zero coinciding with a regular tick has one label');
  assert.ok(Math.abs(zeros[0].x-(76+(box.width-101)/4))<.01,'zero stays at its true media coordinate');
  const alpha=await canvas.evaluate(canvas=>{
    const context=canvas.getContext('2d'),factor=canvas.width/canvas.clientWidth,width=canvas.clientWidth-101;
    const column=x=>{const pixels=context.getImageData(Math.floor((x-1)*factor),Math.floor(25*factor),Math.ceil(3*factor),1).data;let sum=0;for(let i=3;i<pixels.length;i+=4)sum+=pixels[i];return sum;};
    return {zero:column(76+width/4),grid:column(76+width*3/4)};
  });
  assert.ok(alpha.zero>alpha.grid*1.5,'the real zero reference is slightly stronger than an ordinary grid line');
  await move(.3);
  assert.equal(await guide.isVisible(),true);
  assert.equal(await host.locator('.chart-number').first().textContent(),'1','a point readout uses the nearest actual observation');
  assert.ok(Math.abs(Number.parseFloat(await guide.evaluate(el=>el.style.left))-(76+(box.width-101)/2))<.01,'the guide snaps to the same observation');
  assert.equal(await guide.evaluate(el=>getComputedStyle(el).pointerEvents),'none');
  const fieldNames=await readout.locator('dt').allTextContents();
  await page.mouse.move(box.x+50,box.y+40);
  assert.equal(await guide.isVisible(),false,'axis margins do not select data');
  assert.deepEqual(await readout.locator('dd').allTextContents(),['—','—'],'inactive readouts do not retain an unmarked last value');
  assert.deepEqual(await readout.locator('dt').allTextContents(),fieldNames,'clearing a readout retains its field layout');
  await move(.3);await host.screenshot({path:path.join(dir,'point-hover-guide.png')});
  await page.mouse.move(box.x+box.width+5,box.y+40);
  assert.equal(await guide.isVisible(),false,'leaving the canvas removes the transient line');
  await page.evaluate(()=>window.testDrawGuide([[-1,2,{end:0}],[0,4,{end:1}],[1,6,{end:3}]],{
    intervals:true,describe:p=>[{label:'测量区间',value:`[${p[0]}, ${p[2].end})`},{label:'区间值',value:p[1]}],
  }));
  const inside=await move(.5);
  assert.equal(await readout.locator('dd').first().textContent(),'[0, 1)');
  assert.ok(Math.abs(Number.parseFloat(await guide.evaluate(el=>el.style.left))-inside.x)<.01,'an interval guide follows the pointer within its full measurement window');
  await move(.5,130);assert.equal(await readout.locator('dd').first().textContent(),'[0, 1)','vertical pointer motion cannot change an interval statistic');
  await move(0);assert.equal(await readout.locator('dd').first().textContent(),'[0, 1)','an exact boundary belongs to the following half-open interval');
  await move(3);assert.equal(await guide.isVisible(),false,'the final exclusive endpoint does not belong to the last bin');
  await move(.5);await host.screenshot({path:path.join(dir,'interval-hover-guide.png')});
  await page.evaluate(()=>window.testGuidePlot.setRange(.25,2));
  assert.equal(await guide.isVisible(),false);assert.deepEqual(await readout.locator('dd').allTextContents(),['—','—'],'horizontal navigation clears stale readouts');
  assert.equal((await axisLabels()).filter(p=>p.text==='0').length,0,'a viewport excluding zero has no zero reference');
  await move(.5);assert.equal(await readout.locator('dd').first().textContent(),'[0, 1)','a partially visible measurement retains its complete interval boundaries');
  const drag=await move(.5);await page.mouse.down();
  assert.equal(await guide.isVisible(),false,'drag selection does not add a second positioning indicator');
  await page.mouse.move(drag.box.x+76+(drag.box.width-101)*.75,drag.box.y+40);await page.mouse.up();
  assert.equal(await guide.isVisible(),false);
  assert.equal(await page.evaluate(()=>JSON.stringify(window.testGuideData)===window.testGuideOriginal),true,'hovering and zooming leave all observations unchanged');
  for(const [data,count] of [[[[.011024,2],[60,6]],0],[[[-3,2],[-1,6]],0],[[[0,2],[60,6]],1],[[[-.000001,2],[60,6]],1]]){
    await page.evaluate(data=>window.testDrawGuide(data),data);
    assert.equal((await axisLabels()).filter(p=>p.text==='0').length,count);
    assert.equal(Number(await host.locator('[data-field="from"]').inputValue()),data[0][0],'reference lines never force the source start to zero');
  }
  await host.screenshot({path:path.join(dir,'zero-near-edge.png')});
  await page.setViewportSize({width:390,height:844});
  const narrow=await move(45);
  assert.ok(Math.abs(Number.parseFloat(await guide.evaluate(el=>el.style.left))-(narrow.box.width-25))<.1,'a resized point guide remains on the selected endpoint');
  assert.equal(await host.evaluate(el=>el.scrollWidth<=el.clientWidth),true,'the overlay does not widen the chart on a narrow screen');
  await host.screenshot({path:path.join(dir,'hover-guide-mobile.png')});
});

scenario('[charts] clicking relocates a pin and only its displayed line cancels it, without an Escape shortcut',async({page,dir})=>{
  // Declared mathematical observations exercise native pointer/keyboard events.
  await page.evaluate(async()=>{
    const {plot}=await import('/charts.js'),host=document.createElement('section');
    host.id='pin-contract';host.style.cssText='width:661px;max-width:100%;';document.body.append(host);
    window.testPinPicks=[];
    window.testDrawPin=(intervals=false)=>{
      window.testPinPlot?.dispose();
      const data=intervals?[[-1,2,{end:0}],[0,4,{end:1}],[1,6,{end:3}]]:[[-1,2,null,'a'],[.7,6,null,'a'],[3,4,null,'a']];
      window.testPinData=data;window.testPinOriginal=JSON.stringify(data);
      window.testPinPlot=plot(host,data,{unit:'测试量',intervals,
        series:intervals?[]:[{id:'a',name:'曲线 A',color:'#10b981'}],
        describe:intervals?p=>[{label:'测量区间',value:`[${p[0]}, ${p[2].end})`},{label:'区间值',value:p[1]}]:undefined,
        onPick:(p,{x})=>window.testPinPicks.push({record:p[0],x})});
    };
    window.testDrawPin();
  });
  const host=page.locator('#pin-contract'),canvas=host.locator('canvas'),guide=host.locator('.plot-hover-line'),readout=host.locator('.chart-label');
  const position=async(value)=>{
    await canvas.scrollIntoViewIfNeeded();const box=await canvas.boundingBox();
    const a=Number(await host.locator('[data-field="from"]').inputValue()),b=Number(await host.locator('[data-field="to"]').inputValue());
    return {x:box.x+76+(box.width-101)*(value-a)/(b-a),y:box.y+40};
  };
  const move=async(value)=>{const p=await position(value);await page.mouse.move(p.x,p.y);return p;};
  const click=async(value)=>{const p=await position(value);await page.mouse.click(p.x,p.y);};
  const clickLine=async(offset=0)=>{
    await canvas.scrollIntoViewIfNeeded();
    const line=await guide.boundingBox(),box=await canvas.boundingBox();
    await page.mouse.click(line.x+line.width/2+offset,box.y+40);
  };
  await move(.3);
  assert.equal(await guide.evaluate(el=>getComputedStyle(el).borderLeftStyle),'dashed');
  await click(.3);
  const pinned=await readout.textContent(),left=await guide.evaluate(el=>el.style.left),height=(await readout.boundingBox()).height;
  assert.match(await canvas.getAttribute('aria-label'),/读数已固定/);
  assert.equal(await guide.evaluate(el=>getComputedStyle(el).borderLeftStyle),'solid');
  assert.equal(await readout.locator('dd').first().textContent(),'0.7','pinning a point retains the actual observation time');
  await move(2.7);
  assert.equal(await readout.textContent(),pinned,'moving over another point cannot change a pinned readout');
  assert.equal(await guide.evaluate(el=>el.style.left),left);
  const box=await canvas.boundingBox();await page.mouse.move(box.x+box.width+5,box.y+40);
  assert.equal(await guide.isVisible(),true,'an explicit pin survives leaving the plot');
  assert.equal(await readout.textContent(),pinned);
  const lineBox=await guide.boundingBox();
  assert.ok(Math.abs(lineBox.y-box.y-12)<.1,'the overlay starts at the actual canvas, below the legend');
  assert.ok(Math.abs(lineBox.height-(box.height-62))<.1);
  await host.screenshot({path:path.join(dir,'pinned-point-readout.png')});
  await click(.3);
  assert.equal(await readout.textContent(),pinned,'another click selecting the same snapped sample does not cancel away from the line');
  await click(2.7);
  assert.equal(await guide.isVisible(),true,'a different position directly replaces the pin');
  assert.equal(await readout.locator('dd').first().textContent(),'3');
  assert.notEqual(await guide.evaluate(el=>el.style.left),left);
  const relocated=await readout.textContent();
  await page.keyboard.press('Escape');
  assert.equal(await readout.textContent(),relocated,'Escape no longer changes the pin');
  assert.equal(await guide.isVisible(),true);
  assert.equal(await canvas.getAttribute('aria-keyshortcuts'),null);
  assert.doesNotMatch(await canvas.getAttribute('aria-label'),/Esc/);
  await clickLine(-8);
  assert.equal(await guide.isVisible(),true,'a click beyond the line target remains a selection, even if it snaps to the same sample');
  assert.deepEqual(await page.evaluate(()=>window.testPinPicks.map(p=>p.record)),[.7,.7,3,3],'new selections preserve existing detail/navigation callbacks');
  await clickLine(3);
  assert.equal(await guide.isVisible(),false,'the displayed line has a small target even beside the right plot boundary');
  assert.deepEqual(await readout.locator('dd').allTextContents(),['—','—']);
  assert.equal((await readout.boundingBox()).height,height,'clearing values does not collapse the readout');
  assert.equal(await page.evaluate(()=>window.testPinPicks.length),4,'canceling does not select another record');
  await click(.3);await clickLine(-3);
  assert.equal(await guide.isVisible(),false);assert.deepEqual(await readout.locator('dd').allTextContents(),['—','—']);
  await click(2.7);const resizedPin=await readout.textContent();
  await page.setViewportSize({width:390,height:844});
  assert.equal(await host.evaluate(el=>el.scrollWidth<=el.clientWidth),true,'a pin near the old right edge cannot overflow while resize is pending');
  await page.waitForFunction(()=>{
    const canvas=document.querySelector('#pin-contract canvas'),line=document.querySelector('#pin-contract .plot-hover-line');
    return Math.abs(Number.parseFloat(line.style.left)-(canvas.clientWidth-25))<.1;
  });
  assert.equal(await readout.textContent(),resizedPin,'resizing keeps the pinned record and repositions its guide');
  await page.evaluate(()=>window.testPinPlot.setRange(.1,2));
  assert.equal(await guide.isVisible(),false);assert.equal(await host.locator('.is-pinned').count(),1);
  assert.equal(await readout.textContent(),resizedPin,'an offscreen pin retains its original record');
  assert.equal(await host.locator('.plot-y-status').textContent(),'','offscreen pins do not add a status message');
  await click(1.9);
  assert.equal(await readout.textContent(),resizedPin,'an invalid offscreen sample cannot silently clear the pin');
  await host.locator('[data-op="reset"]').click();
  assert.equal(await guide.isVisible(),true,'full view restores the original pin at its data coordinate');
  assert.equal(await readout.textContent(),resizedPin);
  assert.equal(await host.locator('.plot-y-status').textContent(),'');
  await host.locator('[data-op="in"]').click();assert.equal(await guide.isVisible(),false);
  await host.locator('[data-op="right"]').click();assert.equal(await guide.isVisible(),true);
  await host.locator('[data-op="left"]').click();assert.equal(await guide.isVisible(),false);
  await host.locator('[data-op="out"]').click();assert.equal(await guide.isVisible(),true);
  assert.equal(await readout.textContent(),resizedPin,'zoom and pan never replace the fixed record');
  await move(.7);await page.keyboard.down('Control');
  try { await page.mouse.wheel(0,-100); } finally { await page.keyboard.up('Control'); }
  await page.waitForFunction(()=>Number(document.querySelector('#pin-contract [data-field="to"]').value)<3);
  assert.equal(await guide.isVisible(),false);assert.equal(await readout.textContent(),resizedPin,'wheel zoom preserves an offscreen pin');
  await host.locator('[data-op="reset"]').click();assert.equal(await guide.isVisible(),true);
  await page.setViewportSize({width:1440,height:900});
  await page.evaluate(()=>window.testDrawPin(true));
  await click(.25);const interval=await readout.textContent();
  await move(2.5);assert.equal(await readout.textContent(),interval);
  assert.equal(await readout.locator('dd').first().textContent(),'[0, 1)','a pinned interval remains a window statistic');
  const intervalLeft=await guide.evaluate(el=>el.style.left);
  await click(.75);
  assert.equal(await readout.textContent(),interval,'clicking elsewhere within the same window retains its whole-window statistic');
  assert.notEqual(await guide.evaluate(el=>el.style.left),intervalLeft,'the marker still moves within the same measurement window');
  await click(1.5);
  assert.equal(await readout.locator('dd').first().textContent(),'[1, 3)','a new window directly replaces the pinned window');
  await clickLine(-4);assert.equal(await guide.isVisible(),false);
  await click(.25);
  const dragPinLeft=await guide.evaluate(el=>el.style.left);
  await move(-.5);await page.mouse.down();
  const end=await position(1.5);await page.mouse.move(end.x,end.y,{steps:4});
  assert.equal(await guide.isVisible(),true,'drag selection keeps the already pinned line visible');
  assert.equal(await guide.evaluate(el=>el.style.left),dragPinLeft,'the pinned line does not move or blink during selection');
  assert.equal(await readout.textContent(),interval);
  await canvas.screenshot({path:path.join(dir,'pinned-line-during-selection.png')});
  await page.mouse.up();assert.equal(await host.locator('.is-pinned').count(),1);
  assert.equal(await guide.isVisible(),true,'a completed selection restores the pin when its coordinate remains in view');
  assert.equal(await readout.textContent(),interval);
  await move(.5);await page.mouse.down();
  const outside=await position(1.4);await page.mouse.move(outside.x,outside.y,{steps:4});await page.mouse.up();
  assert.equal(await guide.isVisible(),false);assert.equal(await host.locator('.is-pinned').count(),1);
  assert.equal(await readout.textContent(),interval,'excluding the fixed coordinate does not discard its interval statistic');
  assert.equal(await host.locator('.plot-y-status').textContent(),'','clipping the pin does not insert a message');
  await host.locator('[data-op="reset"]').click();assert.equal(await guide.isVisible(),true);
  const reset=await position(.5);await page.mouse.dblclick(reset.x,reset.y);
  assert.equal(await guide.isVisible(),true);assert.equal(await host.locator('[data-field="from"]').inputValue(),'-1');
  assert.equal(await readout.textContent(),interval,'double-click full view restores the pin preceding its two click events');
  const fullBox=await canvas.boundingBox();
  assert.ok(Math.abs(Number.parseFloat(await guide.evaluate(el=>el.style.left))-(76+(fullBox.width-101)*1.25/4))<.1,'full view uses the original fixed coordinate, not the double-click position');
  await clickLine();
  await page.mouse.dblclick(reset.x,reset.y);
  assert.equal(await guide.isVisible(),false,'double-click full view without a prior pin does not create one');
  assert.equal(await page.evaluate(()=>JSON.stringify(window.testPinData)===window.testPinOriginal),true,'pinning never rewrites data');
  await click(.25);assert.equal(await guide.isVisible(),true);
  await page.evaluate(()=>window.testDrawPin());assert.equal(await guide.isVisible(),false,'a replacement dataset starts without a pin');
});

scenario('[charts] hover readouts keep decimal positions and original text across magnitudes, missing values and infinity',async({page,dir})=>{
  // Mathematical boundary observations, not manufactured media measurements.
  const points=[[-10.25,9.85],[-5,77.264674],[0,100.1],[5,1e-10],[10,null],[15,Infinity],[20,0],[25,-3.5],[30,-Infinity]];
  await page.evaluate(async points=>{
    const {plot}=await import('/charts.js'),host=document.createElement('section');
    host.id='hover-readout-contract';document.body.append(host);
    window.testReadoutPoints=points;window.testReadoutOriginal=JSON.stringify(points);
    window.testReadoutPlot=plot(host,points,{unit:'SI'});
  },points);
  const host=page.locator('#hover-readout-contract'),canvas=host.locator('canvas');
  await canvas.scrollIntoViewIfNeeded();
  const box=await canvas.boundingBox();
  let previous;
  for(const [x,value] of points){
    await page.mouse.move(box.x+76+(box.width-101)*(x-points[0][0])/(points.at(-1)[0]-points[0][0]),box.y+40);
    const fields=host.locator('.chart-field'),values=host.locator('.chart-number');
    assert.equal(await values.nth(0).textContent(),quantityNumber(x,6));
    assert.equal(await values.nth(1).textContent(),value===null?'无值':value===Infinity?'∞':value===-Infinity?'−∞':quantityNumber(value,6));
    const geometry=await fields.evaluateAll(fields=>fields.map(field=>{
      const number=field.querySelector('.chart-number'),fraction=field.querySelector('.chart-fraction');
      return {left:field.getBoundingClientRect().left,width:field.getBoundingClientRect().width,decimal:fraction?.getBoundingClientRect().left};
    }));
    if(previous)for(let i=0;i<2;i++){
      assert.ok(Math.abs(geometry[i].left-previous[i].left)<.1,'field anchor must stay fixed');
      assert.ok(Math.abs(geometry[i].width-previous[i].width)<.1,'reserved field width must include missing and infinite states');
      if(geometry[i].decimal!==undefined&&previous[i].decimal!==undefined)assert.ok(Math.abs(geometry[i].decimal-previous[i].decimal)<.1,'decimal column must not move');
    }
    previous=geometry;
    if(Number.isFinite(value))assert.equal(await values.nth(1).getAttribute('title'),'未舍入值（当前图表单位）：'+String(value));
    assert.equal(await host.locator('.chart-exponent:empty').count(),0,'ordinary values reserve no invisible exponent');
    assert.doesNotMatch(await host.locator('.chart-label').textContent(),/[·|]/,'fields do not use loose separator text');
  }
  assert.equal(await page.evaluate(()=>JSON.stringify(window.testReadoutPoints)===window.testReadoutOriginal),true);
  await page.mouse.move(box.x+76+(box.width-101)*5/40,box.y+40);
  await host.screenshot({path:path.join(dir,'hover-readout-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  await canvas.scrollIntoViewIfNeeded();
  const narrow=await canvas.boundingBox();await page.mouse.move(narrow.x+100,narrow.y+40);
  assert.equal(await host.locator('.chart-label').evaluate(el=>el.scrollWidth<=el.clientWidth),true,'readout must wrap without truncating values');
  await host.screenshot({path:path.join(dir,'hover-readout-mobile.png')});
  await page.evaluate(async()=>{
    const {plot}=await import('/charts.js');window.testReadoutPlot.dispose();
    window.testReadoutPlot=plot(document.querySelector('#hover-readout-contract'),window.testReadoutPoints,{unit:'SI',axis:'片段显示帧序号（从 0 开始）'});
  });
  await canvas.scrollIntoViewIfNeeded();
  const longAxis=await canvas.boundingBox();await page.mouse.move(longAxis.x+100,longAxis.y+40);
  assert.equal(await host.locator('.chart-label').evaluate(el=>el.scrollWidth<=el.clientWidth),true,'long axis names also wrap without hiding numbers');
});

scenario('[charts] labeled hover fields stay aligned when frame, type and unit text lengths change',async({page,dir})=>{
  // Presentation contracts, not manufactured media reports or measurements.
  const points=[[4.5,1,{frame:540,type:'B',access:'TRAIL_R',bytes:'188.21 kB'}],[34.141667,2,{frame:4097,type:'P',access:'IDR',bytes:'875 B'}],[35,3,{frame:1000000,type:'I',access:'INTRA_ONLY',bytes:'1.256 MB'}]];
  await page.evaluate(async points=>{
    const {plot}=await import('/charts.js'),host=document.createElement('section');host.id='hover-fields-contract';document.body.append(host);
    window.testFieldPlot=plot(host,points,{describe:p=>[
      {label:'呈现时间（s）',value:p[0],bounds:'x'},
      {label:'显示帧',value:p[2].frame,digits:0,width:10},
      {label:'预测类型',value:p[2].type,width:10},
      {label:'访问类型',value:p[2].access,width:18},
      {label:'关联包大小',value:p[2].bytes,width:18},
    ]});
  },points);
  const host=page.locator('#hover-fields-contract'),canvas=host.locator('canvas');await canvas.scrollIntoViewIfNeeded();
  const box=await canvas.boundingBox();let previous;
  for(const [x,,evidence] of points){
    await page.mouse.move(box.x+76+(box.width-101)*(x-points[0][0])/(points.at(-1)[0]-points[0][0]),box.y+40);
    assert.deepEqual(await host.locator('dt').allTextContents(),['呈现时间（s）','显示帧','预测类型','访问类型','关联包大小']);
    assert.deepEqual(await host.locator('dd').allTextContents(),[quantityNumber(x,6),quantityNumber(evidence.frame,0),evidence.type,evidence.access,evidence.bytes]);
    assert.doesNotMatch(await host.locator('.chart-label').textContent(),/[·|]/);
    const geometry=await host.locator('.chart-field').evaluateAll(fields=>fields.map(field=>{
      const box=field.getBoundingClientRect(),value=field.querySelector('dd').getBoundingClientRect();return {left:box.left,top:box.top+scrollY,width:box.width,valueTop:value.top+scrollY};
    }));
    if(previous)assert.deepEqual(geometry,previous,'all field anchors stay fixed across changing text lengths');
    previous=geometry;
    await host.screenshot({path:path.join(dir,`hover-fields-${evidence.frame}.png`)});
  }
  await page.setViewportSize({width:390,height:844});await canvas.scrollIntoViewIfNeeded();
  const narrow=await canvas.boundingBox();await page.mouse.move(narrow.x+100,narrow.y+40);
  assert.equal(await host.locator('.chart-label').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await host.screenshot({path:path.join(dir,'hover-fields-mobile.png')});
});

scenario('[charts] real canvas count axes retain zero and integer ticks across range modes while continuous axes keep fractions',async({page,dir})=>{
  await observeYAxis(page);
  // Explicit mathematical chart inputs exercise the production renderer, not a fabricated media report.
  await page.evaluate(async()=>{
    const {plot}=await import('/charts.js');
    const host=document.createElement('section');host.id='count-axis-contract';document.body.append(host);
    window.testCountPlot=plot(host,[[0,9,{end:1}],[1,1,{end:2}],[2,0,{end:3}],[3,25,{end:4}]],
      {integerY:true,intervals:true,unit:'计数',xEnd:4});
    const continuous=document.createElement('section');continuous.id='continuous-axis-contract';document.body.append(continuous);
    window.testContinuousPlot=plot(continuous,[[0,.25],[1,.75]],{unit:'连续量'});
  });
  const counts='#count-axis-contract';
  assert.equal(await page.locator(counts+' [data-field="scale"]').inputValue(),'full');
  const full=await yAxisLabels(page,counts);assert.deepEqual(full,['0','5','10','15','20','25']);
  const xMode=page.locator(counts+' [data-field="x-scale"]'),
    xFrom=page.locator(counts+' [data-field="from"]'),xTo=page.locator(counts+' [data-field="to"]');
  assert.equal(await xMode.inputValue(),'full');
  assert.equal(await xFrom.isVisible(),false,'X range inputs start collapsed');
  const compactWidth=(await page.locator(counts+' .plot-range').boundingBox()).width;
  await xMode.selectOption('manual');assert.equal(await xFrom.isVisible(),true);
  assert.ok((await page.locator(counts+' .plot-range').boundingBox()).width>compactWidth,'collapsed X controls save actual toolbar space');
  await xFrom.fill('1');await xTo.fill('3');
  await page.locator(counts+' [data-op="apply"]').click();
  assert.equal(await xMode.inputValue(),'manual');assert.equal(await xFrom.isVisible(),true,'applying a custom range keeps its fields open, like Y');
  assert.equal(await xFrom.inputValue(),'1');assert.equal(await xTo.inputValue(),'3');
  await xFrom.fill('');await page.locator(counts+' [data-op="apply"]').click();
  assert.equal(await xFrom.isVisible(),true,'invalid range stays open without moving the viewport');
  await xMode.selectOption('full');assert.equal(await xFrom.isVisible(),false);
  assert.equal(await xFrom.inputValue(),'0');assert.equal(await xTo.inputValue(),'4','automatic X restores the full range');
  await page.locator(counts+' [data-op="in"]').click();
  await xMode.selectOption('manual');assert.equal(await xFrom.inputValue(),'1');assert.equal(await xTo.inputValue(),'3','custom X starts from the current viewport');
  await page.locator(counts+' [data-op="reset"]').click();
  assert.equal(await xMode.inputValue(),'manual');assert.equal(await xFrom.isVisible(),true,'horizontal browsing keeps the selected editor mode');
  await xMode.selectOption('full');
  await page.evaluate(()=>window.testCountPlot.setRange(0,1));
  assert.deepEqual(await yAxisLabels(page,counts),full,'fixed range retains the full-data peak after horizontal zoom');
  await page.locator(counts+' [data-field="scale"]').selectOption('visible');
  assert.deepEqual(await yAxisLabels(page,counts),['0','2','4','6','8','10']);
  await page.locator(counts).screenshot({path:path.join(dir,'count-axis-nine.png')});
  for(const [start,end] of [[1,2],[2,3]]){
    await page.evaluate(([a,b])=>window.testCountPlot.setRange(a,b),[start,end]);
    assert.deepEqual(await yAxisLabels(page,counts),['0','1'],'all-one and all-zero viewports retain distinct integer labels');
  }
  await page.evaluate(()=>window.testCountPlot.setRange(.25,.75));
  assert.deepEqual(await yAxisLabels(page,counts),['0','2','4','6','8','10'],'partially visible intervals still determine the range');
  await page.locator(counts+' [data-op="reset"]').click();assert.deepEqual(await yAxisLabels(page,counts),full);
  await page.locator(counts+' [data-field="scale"]').selectOption('full');
  assert.deepEqual(await yAxisLabels(page,counts),full);
  const continuous=(await yAxisLabels(page,'#continuous-axis-contract')).map(Number);
  assert.equal(continuous[0],.75);assert.equal(continuous.at(-1),.25);
  assert.ok(continuous.some(value=>!Number.isInteger(value)),'continuous measurements must not be rounded into counts');
  await page.evaluate(()=>{window.testCountPlot.dispose();window.testContinuousPlot.dispose();});
});
scenario('[charts] explicit Y bounds clip outliers without changing values and survive redraws, metric changes and unit prefixes',async({page,dir})=>{
  await observeYAxis(page);
  // Mathematical observations drive the real renderer; no measured report is replaced.
  await page.evaluate(async()=>{
    const {plot}=await import('/charts.js'),host=document.createElement('section');
    host.id='manual-axis-contract';document.body.append(host);
    const data=[[0,3],[1,4],[2,1000],[3,5]];
    window.testManualData=data;window.testManualOriginal=JSON.stringify(data);
    window.testRedrawY=(options={},points=data)=>{
      window.testManualPlot?.dispose();
      window.testManualPlot=plot(host,points,{integerY:true,unit:'计数',...options});
    };
    window.testRedrawY();
  });
  const host='#manual-axis-contract',mode=page.locator(host+' [data-field="scale"]');
  assert.equal(await page.locator(host+' [data-field="y-min"]').isVisible(),false,'automatic mode keeps manual fields collapsed');
  assert.equal(await page.locator(host+' .plot-y-status').textContent(),'');
  await setYBounds(page,host,3,7);
  assert.equal(await mode.inputValue(),'manual');
  assert.deepEqual(await yAxisLabels(page,host),['3','4','5','6','7']);
  assert.match(await page.locator(host+' .plot-y-status').textContent(),/下限非零.*上方 1 项、下方 0 项/);
  await page.locator(host+' [data-field="x-scale"]').selectOption('manual');
  await page.locator(host+' [data-field="from"]').fill('0.5');await page.locator(host+' [data-field="to"]').fill('2.5');
  await page.locator(host+' [data-op="apply"]').click();
  assert.deepEqual(await yAxisLabels(page,host),['3','4','5','6','7'],'custom X must preserve locked Y');
  await page.locator(host+' [data-field="x-scale"]').selectOption('full');
  assert.equal(await mode.inputValue(),'manual');assert.deepEqual(await yAxisLabels(page,host),['3','4','5','6','7']);
  await singleRow(page.locator(host+' .plot-controls > div'),3);
  const pixels=await page.locator(host+' canvas').evaluate(canvas=>{
    const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,
      factor=canvas.width/canvas.clientWidth;let painted=0,overflow=0;
    for(let y=0;y<canvas.height;y++)for(let x=0;x<canvas.width;x++){
      const i=(y*canvas.width+x)*4;
      if(pixels[i]===16&&pixels[i+1]===185&&pixels[i+2]===129&&pixels[i+3]){
        painted++;if(y<12*factor||y>180*factor)overflow++;
      }
    }
    return {painted,overflow};
  });
  assert.ok(pixels.painted>0);assert.equal(pixels.overflow,0,'data strokes must not paint into axis-label margins');
  await page.locator(host).screenshot({path:path.join(dir,'manual-y-outlier.png')});
  await page.locator(host+' [data-op="in"]').click();
  assert.deepEqual(await yAxisLabels(page,host),['3','4','5','6','7']);
  await page.locator(host+' [data-op="reset"]').click();
  assert.deepEqual(await yAxisLabels(page,host),['3','4','5','6','7'],'horizontal reset must not unlock Y');
  await page.locator(host+' [data-field="y-min"]').fill('');
  await page.locator(host+' [data-op="apply-y"]').click();
  assert.match(await page.locator(host+' .plot-y-status').textContent(),/范围未应用/);
  assert.deepEqual(await yAxisLabels(page,host),['3','4','5','6','7']);
  await setYBounds(page,host,7,3);
  assert.match(await page.locator(host+' .plot-y-status').textContent(),/范围未应用/);
  await mode.selectOption('full');
  assert.equal(await page.locator(host+' [data-field="y-min"]').isVisible(),false);
  assert.equal(await page.locator(host+' [data-field="y-min"]').getAttribute('aria-invalid'),null);
  assert.equal(await page.locator(host+' [data-field="y-max"]').getAttribute('aria-invalid'),null);
  await setYBounds(page,host,2.5,8.5);
  assert.equal(await page.locator(host+' [data-field="y-min"]').inputValue(),'2.5');
  assert.equal(await page.locator(host+' [data-field="y-max"]').inputValue(),'8.5');
  assert.ok((await yAxisLabels(page,host)).map(Number).every(Number.isInteger));
  await page.evaluate(()=>window.testRedrawY({},[[0,0],[3,10000]]));
  assert.equal(await mode.inputValue(),'manual');
  assert.equal(await page.locator(host+' [data-field="y-max"]').inputValue(),'8.5','redrawing different curves cannot enlarge a locked range');
  await page.evaluate(()=>window.testRedrawY({integerY:false,unit:'连续量'},[[0,.25],[3,.75]]));
  assert.equal(await mode.inputValue(),'full','unrelated metrics must not inherit count bounds');
  await page.evaluate(()=>window.testRedrawY());
  assert.equal(await mode.inputValue(),'manual');
  assert.equal(await page.locator(host+' [data-field="y-min"]').inputValue(),'2.5');
  await mode.selectOption('full');
  assert.equal(await mode.inputValue(),'full');
  const automatic=await yAxisLabels(page,host);
  await mode.selectOption('manual');
  await page.evaluate(()=>window.testRedrawY({},[[0,0],[3,1]]));
  assert.deepEqual(await yAxisLabels(page,host),automatic,'lock-current freezes the displayed automatic range');
  await page.evaluate(()=>window.testRedrawY({integerY:false,unit:'kbit/s',yKey:'rate',yFactor:1000},[[0,3],[3,5]]));
  await setYBounds(page,host,1,4);
  await page.evaluate(()=>window.testRedrawY({integerY:false,unit:'Mbit/s',yKey:'rate',yFactor:1000000},[[0,.003],[3,.005]]));
  assert.equal(await mode.inputValue(),'manual');
  assert.equal(await page.locator(host+' [data-field="y-min"]').inputValue(),'0.001');
  assert.equal(await page.locator(host+' [data-field="y-max"]').inputValue(),'0.004','prefix changes preserve the same physical bounds');
  assert.equal(await page.evaluate(()=>JSON.stringify(window.testManualData)===window.testManualOriginal),true);
  await page.evaluate(()=>window.testManualPlot.dispose());
});
scenario('[charts] bars and stems use the data zero baseline within arbitrary Y view ranges',async({page,dir})=>{
  // Mathematical chart inputs, not a fabricated media report.
  await page.evaluate(async()=>{
    const {plot}=await import('/charts.js');
    const data=[[0,2,{type:'P'}],[1,0,{type:'P'}],[2,4,{type:'P'}]];
    window.testBaselineData=data;window.testBaselineOriginal=JSON.stringify(data);
    window.testBaselinePlots=[];
    for(const frames of [true,false]){
      const host=document.createElement('section');host.id=frames?'baseline-bars':'baseline-stems';document.body.append(host);
      window.testBaselinePlots.push(plot(host,data,{frames,stems:!frames,xEnd:3,unit:'包大小'}));
    }
  });
  for(const host of ['#baseline-bars','#baseline-stems']){
    for(const [lo,hi] of [[-2,6],[1,5],[-6,-2]]){
      await setYBounds(page,host,lo,hi);
      const pixels=await page.locator(host+' canvas').evaluate((canvas,[lo,hi])=>{
        const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,
          factor=canvas.width/canvas.clientWidth,base=canvas.clientHeight-50,
          zero=base-(0-lo)/(hi-lo)*(base-12);
        let painted=0,negativeRegion=0;
        for(let y=Math.ceil(12*factor);y<Math.floor(base*factor);y++)for(let x=0;x<canvas.width;x++){
          const i=(y*canvas.width+x)*4;
          if(data[i]===118&&data[i+1]===169&&data[i+2]===237&&data[i+3]){
            painted++;if(y>(zero+1)*factor)negativeRegion++;
          }
        }
        return {painted,negativeRegion};
      },[lo,hi]);
      assert.equal(pixels.negativeRegion,0,'nonnegative data must not paint below zero');
      if(hi<0)assert.equal(pixels.painted,0,'an entirely negative viewport contains no positive bars or stems');
      else assert.ok(pixels.painted>0,'visible positive data remains drawn');
      if(lo===-2)await page.locator(host).screenshot({path:path.join(dir,host.slice(1)+'-negative-axis.png')});
    }
  }
  assert.equal(await page.evaluate(()=>JSON.stringify(window.testBaselineData)===window.testBaselineOriginal),true);
  await page.evaluate(()=>window.testBaselinePlots.forEach(plot=>plot.dispose()));
});
scenario('[charts] [comparison] actual anticorrelated video retains negative SSIM in the graph and exported report',async({page,app,dir})=>{
  await observeYAxis(page);
  const reference=path.join(dir,'checker.nut'),candidate=path.join(dir,'inverted-checker.nut');
  for(const [file,expression] of [[reference,'255*mod(X+Y,2)'],[candidate,'255*(1-mod(X+Y,2))']])
    await run(FF,['-v','error','-y','-f','lavfi','-i',`nullsrc=size=32x32:rate=4:duration=1,format=gray,geq=lum='${expression}'`,'-c:v','ffv1','-level','3','-pix_fmt','gray',file]);
  await page.locator('[data-mode="compare"]').click();
  await page.locator('#reference').fill(reference);await page.locator('#candidate').fill(candidate);await page.locator('#confirm').check();
  const {report}=await runTask(page,app,'#compare'),ssim=report.metrics.ssim;
  assert.ok(ssim.pooled<0&&ssim.values.every(value=>value<0&&value>=-1),'FFmpeg reports negative SSIM for actual opposite sample patterns');
  assert.ok(report.metrics.psnr.values.every(value=>value===0),'maximum opposite integer samples produce zero PSNR');
  assert.ok((await yAxisLabels(page,'#metric-ssim')).map(Number).some(value=>value<0));
  await setYBounds(page,'#metric-ssim',-1,0);
  await page.locator('#metric-ssim').screenshot({path:path.join(dir,'negative-ssim.png')});
  const exported=await download(page,'#compare-export',path.join(dir,'negative-ssim.json'));
  assert.deepEqual(exported.results[0].report.metrics.ssim,ssim,'signed scores survive chart view changes and export');
  await writeFile(path.join(dir,'report.json'),JSON.stringify(report));
});
async function repeatPosition(page,time){
  const canvas=page.locator('#repeat-overview canvas'),box=await canvas.boundingBox(),lo=Number(await page.locator('#repeat-overview [data-field="from"]').inputValue()),hi=Number(await page.locator('#repeat-overview [data-field="to"]').inputValue());
  return {x:76+(time-lo)/(hi-lo)*(box.width-101),y:70};
}
function repeatField(page,label){return page.locator('#repeat-overview .chart-field').filter({has:page.getByText(label,{exact:true})}).locator('dd');}
scenario('[repeat-analysis] independent target displays actual runs, original timing, verified preview, RGB difference and portable evidence',async({page,app,dir})=>{
  await observeYAxis(page);
  const file=path.join(dir,'duplicates.nut');
  await run(FF,['-v','error','-y','-f','lavfi','-i','color=size=128x96:rate=24:duration=3','-c:v','rawvideo',file]);
  await preview(page,file);await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();
  await page.locator('#repeat-enabled').check();assert.equal(await page.locator('#repeat-options').isVisible(),true);await enableFreeze(page);
  const {report}=await runTask(page,app,'#enqueue-analyze');assert.equal(report.repeatAnalysis.exact.duplicates,71);assert.equal(report.repeatAnalysis.exact.comparisons,71);
  const host=page.locator('#repeat-result');assert.match(await host.textContent(),/精确重复/);assert.match(await host.textContent(),/N−1/);
  assert.equal(report.repeatAnalysis.effectiveFrameRate.fps,1/3);
  assert.equal(report.repeatAnalysis.approximateEffectiveFrameRate.noise,0.001);
  assert.equal(report.repeatAnalysis.approximateEffectiveFrameRate.fps,1/3);
  const rateCard=host.locator('.repeat-cards > #repeat-effective-frame-rate');
  assert.equal(await rateCard.locator('strong').innerText(),'0.33333333 fps');
  assert.equal(await rateCard.locator('span').count(),1);
  assert.equal(report.repeatAnalysis.nonAdjacentFingerprintRuns,0);
  assert.equal(report.repeatAnalysis.duplicateFingerprintFrames,71);
  assert.equal(await host.locator('#repeat-full-clip-duplicate-frames strong').innerText(),'71 / 72');
  assert.equal(await host.locator('#repeat-full-clip-duplicate-frames .repeat-count-percent').innerText(),'98.61%');
  assert.equal(await host.locator('#repeat-non-adjacent').textContent(),'非相邻同指纹复现 0 段');
  await singleRow(host.locator('.repeat-cards > .card'),4);
  assert.ok((await host.locator('.repeat-cards').boundingBox()).height<85,'important repeat statistics use a compact strip');
  assert.deepEqual(await host.locator('.repeat-cards > .card > span:first-child').allTextContents(),['原视频平均帧率','有效帧率（相邻精确判重）','有效帧率（相邻近似判重）','全片精确重复帧数（同指纹）/总帧数']);
  assert.deepEqual(await host.locator('.repeat-cards > .card strong').allTextContents(),['24 fps','0.33333333 fps','0.33333333 fps','71 / 72']);
  const spacing=await host.locator('.repeat-cards > .card').evaluateAll(cards=>{
    const center=element=>{const {left,width}=element.getBoundingClientRect();return left+width/2;};
    const centers=cards.map(center);
    return {
      gaps:centers.slice(1).map((x,i)=>x-centers[i]),
      offsets:cards.flatMap((card,i)=>[...card.children].map(child=>Math.abs(center(child)-centers[i]))),
    };
  });
  assert.ok(Math.max(...spacing.gaps)-Math.min(...spacing.gaps)<1,'card centers are evenly spaced');
  assert.ok(spacing.offsets.every(offset=>offset<1),'headings, values and notes are centered in their cards');
  assert.equal(await host.locator('#repeat-approximate-effective-frame-rate span').getAttribute('title'),'静止检测均差阈值 0.001');
  assert.match(await host.locator('#repeat-analysis-size').textContent(),/^分析规模\s+72 帧$/);
  assert.match(await host.locator('#repeat-adjacent-count').textContent(),/占相邻比较 100%/);
  await singleRow(page.locator('#repeat-overview .plot-controls > div'),3);
  await host.locator('.repeat-cards').screenshot({path:path.join(dir,'repeat-summary-desktop.png')});
  await page.locator('#repeat-overview .plot-controls').screenshot({path:path.join(dir,'repeat-controls-desktop.png')});
  assert.deepEqual(await yAxisLabels(page,'#repeat-overview'),['0','1'],'actual repeated-frame report opts into a zero-based integer axis');
  assert.equal(await page.locator('#frame-plot').count(),0);assert.equal(await page.locator('#bitrate').count(),0);
  const evidence=host.locator('#repeat-evidence');
  assert.equal(await evidence.evaluate(el=>el.open),false,'supporting evidence starts collapsed');
  assert.match(await host.locator('#repeat-timing-status').textContent(),/原始时间戳完整且严格递增/);
  assert.equal(await host.locator('#repeat-timing-status').isVisible(),false,'normal timing belongs with the detailed timing evidence');
  await host.locator('#repeat-overview canvas').hover({position:await repeatPosition(page,1)});
  assert.equal(await repeatField(page,'结束（s）').innerText(),'未报告（开放）');
  assert.equal(await repeatField(page,'持续（s）').innerText(),'未知');
  assert.match(await host.locator('#repeat-constant-summary').textContent(),/原 PTS 证实 ≥2 秒.*1 段/);
  assert.equal(await host.locator('#repeat-constant-summary').isVisible(),false);
  assert.match(await host.locator('#repeat-source').textContent(),/原生格式 .*8-bit/);
  assert.match(await host.locator('#repeat-interpretation').textContent(),/正常静止画面.*不能据此认定录制故障/);
  assert.equal(await host.locator('#repeat-source').isVisible(),false);
  assert.equal(await host.locator('#repeat-interpretation').isVisible(),false);
  assert.equal(await host.locator('#repeat-differences').isVisible(),false,'difference bands stay inside the default-collapsed evidence panel');
  assert.equal(await host.locator('#repeat-method p').first().isVisible(),false,'technical basis does not crowd the default view');
  assert.doesNotMatch(await host.innerText(),/SHA-256|N−1|资格验证/);
  await host.screenshot({path:path.join(dir,'repeat-results-compact.png')});
  assert.deepEqual(await host.locator('#repeat-evidence > summary, #repeat-review > summary').allTextContents(),['检测明细与导出','原帧复核']);
  assert.equal(await host.locator('[data-rows="frames"] table').count(),0,'large tables are not populated until requested');
  await evidence.locator(':scope > summary').click();await host.locator('[data-rows="runs"] tbody tr').waitFor();
  assert.equal(await host.locator('#repeat-timing-status').isVisible(),false);
  assert.equal(await host.locator('.repeat-statistics').isVisible(),true);
  await host.locator('#repeat-method > summary').click();
  assert.equal(await host.locator('#repeat-source').isVisible(),true);
  assert.equal(await host.locator('#repeat-interpretation').isVisible(),true);
  assert.match(await host.locator('#repeat-overview-method').innerText(),/点击可定位.*图表分组不改变原始计数/);
  await host.locator('#repeat-method > summary').click();
  const summaries=await host.locator('summary').allTextContents();
  const headings=await evidence.locator('h4').allTextContents();
  assert.ok(headings.includes('连续重复段 · 1 段'));assert.match(await host.locator('#repeat-freeze-details > summary').textContent(),/静止候选 · 1 段/);
  assert.ok(headings.includes('连续样本不变区间'));assert.equal(report.repeatAnalysis.configurationVersion,2);
  assert.equal(await host.locator('#repeat-differences').isVisible(),true);
  assert.match(await host.locator('#repeat-differences').innerText(),/相邻帧最大样本差分布.*不代表异常等级或视觉差异程度/s);
  await singleRow(host.locator('.repeat-metrics > div'),4);
  for(const [band,count]of Object.entries(report.repeatAnalysis.differenceSummary.counts)){
    const label={equal:'逐值相等','one-code':'最大差 1 码值','two-codes':'最大差 2 码值',larger:'最大差超过 2 码值'}[band];
    const metric=host.locator('#repeat-differences dl > div').filter({has:page.getByText(label,{exact:true})});
    assert.equal(await metric.locator('dd').innerText(),`${count.toLocaleString('zh-CN')} 次`,'each visible value retains its measured band');
  }
  assert.equal(await host.locator('#repeat-method').evaluate(el=>el.open),false);
  await host.locator('#repeat-method > summary').click();
  assert.match(await host.locator('#repeat-method').innerText(),/直接核对全部有效样本逐值相等.*SHA-256.*71 次相邻比较.*N−1/s);
  assert.match(await host.locator('#repeat-method').innerText(),/不代表录制丢帧率.*色彩解释标签不属于样本相等判据/s);
  await host.locator('#repeat-method > summary').click();
  await host.locator('[data-rows="constant"] tbody tr').waitFor();
  const constantDownload=page.waitForEvent('download');await host.locator('[data-csv="constant"]').click();
  const constantFile=path.join(dir,'constant.csv');await(await constantDownload).saveAs(constantFile);assert.match(await readFile(constantFile,'utf8'),/observedTicks/);
  assert.ok(summaries.every(text=>!text.includes('已完成')&&!text.includes('方法与证据口径')));
  assert.equal(await host.locator('[data-page="runs:1"]').isVisible(),false);
  await host.locator('#repeat-timing-details > summary').click();
  assert.equal(await host.locator('#repeat-timing-status').isVisible(),true);
  await host.locator('[data-rows="intervals"] tbody tr').first().waitFor();
  assert.equal(await host.locator('[data-rows="intervals"] tbody tr').count(),report.repeatAnalysis.timeline.intervals.length);
  await host.locator('#repeat-freeze-details > summary').click();
  await host.locator('[data-rows="segments"] tbody tr').waitFor();
  assert.match(await host.locator('[data-rows="segments"]').textContent(),/未报告结束（开放区间）/);
  const segment=report.repeatAnalysis.freeze.segments[0];
  assert.equal(await host.locator('[data-rows="segments"] tbody tr td').nth(0).textContent(),segment.start);
  await host.locator('[data-rows="segments"] [data-frame]').click();
  assert.equal(await page.locator('#repeat-frame').inputValue(),String(segment.detectedAtFrame));
  const segmentDownload=page.waitForEvent('download');await host.locator('[data-csv="segments"]').click();
  const segmentFile=path.join(dir,'segments.csv');await(await segmentDownload).saveAs(segmentFile);
  assert.match(await readFile(segmentFile,'utf8'),/"start","end","duration","detectedAtFrame","endDetectedAtFrame"/);
  await host.locator('summary').filter({hasText:'检测事件明细与 CSV'}).click();
  await host.locator('[data-rows="freeze"] tbody tr').first().waitFor();
  assert.equal(await host.locator('[data-rows="freeze"] tbody tr').count(),report.repeatAnalysis.freeze.events.length);
  await host.locator('[data-rows="frames"] tbody tr').first().waitFor();
  assert.equal(await host.locator('[data-rows="frames"] tbody tr').count(),50);
  const frameDownload=page.waitForEvent('download');await host.locator('[data-csv="frames"]').click();
  const frameFile=path.join(dir,'frames.csv');await(await frameDownload).saveAs(frameFile);assert.match(await readFile(frameFile,'utf8'),/"equalPrevious","difference"/);
  assert.match(await readFile(frameFile,'utf8'),/native-integer-difference-v1/);
  await host.locator('[data-page="frames:1"]').click();
  assert.equal(await host.locator('[data-rows="frames"] tbody tr').count(),22);
  await host.locator('[data-rows="runs"] [data-frame="0"]').click();assert.equal(await page.locator('#repeat-frame').inputValue(),'0');
  await page.locator('#repeat-frame').fill('1');await page.locator('#repeat-preview').click();
  await page.waitForFunction(()=>document.querySelector('#repeat-preview-images')?.querySelectorAll('img').length===2&&document.querySelector('#repeat-preview-images canvas'));
  assert.match(await page.locator('#repeat-preview-status').textContent(),/原帧指纹已核对/);
  const difference=await page.locator('#repeat-preview-images canvas').evaluate(c=>{const a=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let max=0;for(let i=0;i<a.length;i++)if(i%4!==3)max=Math.max(max,a[i]);return max;});assert.equal(difference,0);
  const pending=page.waitForEvent('download');await host.locator('[data-csv="runs"]').click();const csv=await pending;const csvFile=path.join(dir,'runs.csv');await csv.saveAs(csvFile);assert.match(await readFile(csvFile,'utf8'),/next-original-pts|last-ffprobe-duration|unknown/);
  const exported=path.join(dir,'repeat-report.json');const portable=await download(page,'#inspect-export',exported);assert.deepEqual(portable.results[0].report.repeatAnalysis,report.repeatAnalysis);
  await importReport(page,exported);assert.match(await page.locator('#repeat-result').textContent(),/精确重复/);
  assert.equal(await rateCard.locator('strong').innerText(),'0.33333333 fps');
  assert.equal(await host.locator('#repeat-full-clip-duplicate-frames strong').innerText(),'71 / 72');
  assert.equal(await evidence.evaluate(el=>el.open),false,'importing a report also starts with collapsed evidence');
  assert.equal(await host.locator('#repeat-differences').isVisible(),false);
  assert.equal(await host.locator('[data-rows="runs"] tbody tr').count(),0);
  await evidence.locator(':scope > summary').click();await host.locator('[data-rows="runs"] tbody tr').waitFor();
  assert.equal(await host.locator('[data-rows="runs"] tbody tr').count(),1);
  await page.setViewportSize({width:390,height:844});
  const cardPositions=await host.locator('.repeat-cards > .card').evaluateAll(cards=>cards.map(card=>{
    const {left,top}=card.getBoundingClientRect();
    return {left,top};
  }));
  assert.equal(cardPositions[0].top,cardPositions[1].top);
  assert.ok(cardPositions[1].left>cardPositions[0].left);
  assert.ok(cardPositions[2].top>cardPositions[0].top);
  await page.locator('#repeat-overview [data-field="scale"]').selectOption('manual');
  await page.locator('#repeat-overview [data-field="x-scale"]').selectOption('manual');
  const fits=await host.evaluate(el=>{
    const bounds=el.getBoundingClientRect();
    return [...el.querySelectorAll('.repeat-cards > .card,.repeat-metrics > div,.plot-controls button,.plot-controls input,.plot-controls select')]
      .filter(item=>item.getClientRects().length).every(item=>{const r=item.getBoundingClientRect();return r.left>=bounds.left&&r.right<=bounds.right;});
  });
  assert.equal(fits,true,'narrow layouts wrap cards and manual controls inside the result');
  await page.locator('#repeat-overview .plot-controls').screenshot({path:path.join(dir,'repeat-controls-mobile.png')});
  await writeFile(path.join(dir,'report.json'),JSON.stringify(report));
});
scenario('[repeat-analysis] empty and single-frame results explain what was measured without empty tables or success labels',async({page,app,dir})=>{
  await preview(page,media.sitiSource);await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();
  await page.locator('#repeat-enabled').check();await enableFreeze(page);
  const {report}=await runTask(page,app,'#enqueue-analyze');
  assert.equal(report.repeatAnalysis.exact.duplicates,0);assert.equal(report.repeatAnalysis.freeze.segments.length,0);
  assert.equal(report.repeatAnalysis.duplicateFingerprintFrames,0);
  const host=page.locator('#repeat-result');
  await host.locator('#repeat-evidence > summary').click();await host.locator('[data-rows="runs"] p').waitFor();
  assert.match(await host.locator('[data-rows="runs"]').textContent(),/未发现相邻帧/);
  assert.equal(await host.locator('[data-page-label="runs"]').textContent(),'');
  assert.equal(await host.locator('[data-csv="runs"]').isVisible(),true);
  assert.equal(await host.locator('[data-rows="runs"] table').count(),0);
  assert.match(await host.locator('#repeat-freeze-details > summary').textContent(),/未检出/);
  assert.equal(await host.locator('#repeat-freeze-track').count(),0,'empty results do not invent a time distribution');
  await host.locator('#repeat-freeze-details > summary').click();
  await host.locator('[data-rows="segments"] p').waitFor();
  assert.match(await host.locator('[data-rows="segments"]').textContent(),/持续至少 2 s.*不排除更短/);
  assert.equal(await host.locator('[data-page="segments:1"]').isVisible(),false);
  const pending=page.waitForEvent('download');await host.locator('[data-csv="segments"]').click();
  const file=path.join(dir,'empty-segments.csv');await(await pending).saveAs(file);
  const csv=await readFile(file,'utf8');assert.match(csv,/"start","end","duration","detectedAtFrame","endDetectedAtFrame"/);assert.equal(csv.trim().split('\r\n').length,1);
  const single=path.join(dir,'single.nut');
  await run(FF,['-v','error','-y','-f','lavfi','-i','color=size=128x96:rate=24','-frames:v','1','-c:v','rawvideo',single]);
  await preview(page,single);const result=await runTask(page,app,'#enqueue-analyze');assert.equal(result.report.repeatAnalysis.frames.length,1);
  assert.equal(result.report.repeatAnalysis.duplicateFingerprintFrames,0);
  assert.equal(await host.locator('#repeat-full-clip-duplicate-frames strong').innerText(),'0 / 1');
  assert.equal(await host.locator('#repeat-full-clip-duplicate-frames .repeat-count-percent').innerText(),'0%');
  assert.match(await host.locator('#repeat-summary').innerText(),/仅有一帧，无法比较相邻画面或计算相邻间隔/);
  assert.match(await host.locator('#repeat-adjacent-count').textContent(),/比例不可计算/);
  await host.locator('#repeat-evidence > summary').click();await host.locator('[data-rows="runs"] p').waitFor();
  assert.match(await host.locator('[data-rows="runs"]').textContent(),/仅有一帧/);
  await host.locator('#repeat-timing-details > summary').click();
  await host.locator('[data-rows="intervals"] p').waitFor();
  assert.match(await host.textContent(),/仅有一帧，无法比较相邻画面或计算相邻间隔/);
  assert.equal(await host.locator('[data-rows="intervals"] table').count(),0);
  assert.equal(await host.locator('[data-page="intervals:1"]').isVisible(),false);
  // Presentation-only status fixtures, not media measurements or importable reports.
  const statusMessages=await page.evaluate(async original=>{
    const {repeatHTML}=await import('/repeat-view.js');
    const cases=[
      {...original,timeBase:null,effectiveFrameRate:{method:original.effectiveFrameRate.method,fps:null,reason:'invalid-time-base'},
        approximateEffectiveFrameRate:{...original.approximateEffectiveFrameRate,fps:null,reason:'invalid-time-base'},
        constant:{...original.constant,status:'unavailable',unresolvedRuns:1},freeze:{status:'unavailable',reason:'时间证据不足'}},
      {...original,timeline:{...original.timeline,status:'partial'},constant:{...original.constant,status:'partial',unresolvedRuns:1},freeze:{status:'failed',reason:'检测进程退出'}},
    ];
    return cases.map(value=>{
      const doc=new DOMParser().parseFromString(repeatHTML(value),'text/html');
      const rate=doc.querySelector('#repeat-effective-frame-rate');
      return {summary:doc.querySelector('#repeat-summary').textContent,constant:doc.querySelector('#repeat-constant-summary').textContent,freeze:doc.querySelector('#repeat-freeze').textContent,rate:rate.querySelector('strong').textContent,rateNote:rate.lastElementChild.textContent,originalRate:doc.querySelector('#repeat-original-frame-rate strong').textContent};
    });
  },report.repeatAnalysis);
  assert.match(statusMessages[0].summary,/缺少有效时间基.*1 段重复的持续时间未能核定/);
  assert.equal(statusMessages[0].rate,'无法计算');
  assert.equal(statusMessages[0].originalRate,'无法计算');
  assert.equal(statusMessages[0].rateNote,'缺少有效时间基');
  assert.match(statusMessages[1].summary,/时间戳有缺失或非递增.*持续时间未能核定/);
  assert.match(statusMessages[0].freeze,/无法判断.*时间证据不足/);
  assert.match(statusMessages[1].freeze,/检测失败.*检测进程退出/);
  assert.match(statusMessages[0].constant,/0 段 · 无法判断/);
  assert.match(statusMessages[1].constant,/0 段 · 部分可用/);
});
scenario('[repeat-analysis] closed freeze candidates show upstream start, end and duration without changing event evidence',async({page,app,dir})=>{
  const file=path.join(dir,'closed-freeze.nut');
  await run(FF,['-v','error','-y','-f','lavfi','-i','color=size=128x96:rate=24:duration=3','-f','lavfi','-i','testsrc2=size=128x96:rate=24:duration=1','-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0','-c:v','rawvideo',file]);
  await preview(page,file);await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();await page.locator('#repeat-enabled').check();await enableFreeze(page);
  const {report}=await runTask(page,app,'#enqueue-analyze'),segment=report.repeatAnalysis.freeze.segments[0];assert.ok(segment.end!==null&&segment.duration!==null);
  const host=page.locator('#repeat-result');
  assert.equal(await host.locator('#repeat-evidence').evaluate(el=>el.open),false);
  await host.locator('#repeat-overview canvas').hover({position:await repeatPosition(page,1)});
  assert.equal(await repeatField(page,'开始（s）').innerText(),segment.start);
  assert.equal(await repeatField(page,'结束（s）').innerText(),segment.end);
  assert.equal(await repeatField(page,'持续（s）').innerText(),segment.duration);
  await host.locator('#repeat-freeze-details > summary').click();
  await host.locator('[data-rows="segments"] tbody tr').first().waitFor();
  assert.deepEqual((await host.locator('[data-rows="segments"] tbody tr').first().locator('td').allTextContents()).slice(0,4),[segment.start,segment.end,segment.duration,String(segment.detectedAtFrame)]);
  await host.locator('#repeat-freeze').screenshot({path:path.join(dir,'repeat-results-expanded.png')});
});
scenario('[repeat-analysis] eight real static candidates share the existing count plot, retain actual time boundaries and preserve review and exports',async({page,app,dir})=>{
  const raw=path.join(dir,'eight-static.raw'),file=path.join(dir,'eight-static.nut');
  const frames=Array.from({length:128},(_,frame)=>Buffer.alloc(32*32,frame%16<12?40+40*(Math.floor(frame/16)%2):frame%2?220:160));
  await writeFile(raw,Buffer.concat(frames));
  await run(FF,['-v','error','-y','-f','rawvideo','-pixel_format','gray','-video_size','32x32','-framerate','4','-i',raw,'-c:v','rawvideo',file]);
  await preview(page,file);await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();await page.locator('#repeat-enabled').check();await enableFreeze(page);
  const {report}=await runTask(page,app,'#enqueue-analyze'),r=report.repeatAnalysis;
  assert.equal(r.freeze.status,'complete',r.freeze.reason);assert.equal(r.freeze.segments.length,8);
  const host=page.locator('#repeat-result'),body=host.locator(':scope > .report-section-body'),canvas=host.locator('#repeat-overview canvas'),candidates=host.locator('#repeat-freeze'),rows=candidates.locator('[data-rows="segments"] tbody tr');
  assert.equal(await host.locator('canvas').count(),1,'candidates reuse the existing duplicate-count canvas');
  assert.equal(await host.locator('svg').count(),0);assert.equal(await rows.count(),0);
  assert.match(await canvas.getAttribute('aria-label'),/原始时间/);
  assert.equal(Number(await host.locator('#repeat-overview [data-field="to"]').inputValue()),31.75,'the endpoint is the last observed PTS');
  for(let i=0;i<r.freeze.segments.length;i++){
    const segment=r.freeze.segments[i],position=await repeatPosition(page,(Number(segment.start)+Number(segment.end))/2);
    await canvas.hover({position});
    assert.equal(await repeatField(page,'静止候选').innerText(),String(i+1)+' / 8');
    assert.deepEqual(await Promise.all(['开始（s）','结束（s）','持续（s）'].map(label=>repeatField(page,label).innerText())),[segment.start,segment.end,segment.duration]);
    assert.equal(await repeatField(page,'精确重复次数').innerText(),'1');
  }
  const inside=await repeatPosition(page,1.5),outside=await repeatPosition(page,3.5);
  const alpha=await canvas.evaluate((el,positions)=>{const c=el.getContext('2d'),d=el.width/el.clientWidth;return positions.map(p=>c.getImageData(Math.floor(p.x*d),Math.floor(p.y*d),1,1).data[3]);},[inside,outside]);
  assert.ok(alpha[0]>alpha[1],'candidate intervals are drawn behind the original curve');
  await canvas.hover({position:outside});assert.equal(await repeatField(page,'静止候选').innerText(),'无');assert.equal(await repeatField(page,'精确重复次数').innerText(),'0');
  await page.locator('#toggle-island').click();
  await host.screenshot({path:path.join(dir,'eight-static-integrated.png')});
  await body.locator(':scope > summary').click();assert.equal((await host.innerText()).trim(),'重复帧与时间诊断');
  await body.locator(':scope > summary').click();
  await canvas.click({position:await repeatPosition(page,29.5)});
  assert.equal(await host.locator('#repeat-review').evaluate(el=>el.open),true);
  assert.equal(await host.locator('#repeat-frame').inputValue(),String(r.freeze.segments[7].detectedAtFrame));
  await candidates.locator('#repeat-freeze-details > summary').click();await rows.first().waitFor();assert.equal(await rows.count(),8);
  for(let i=0;i<r.freeze.segments.length;i++){
    const segment=r.freeze.segments[i];assert.deepEqual((await rows.nth(i).locator('td').allTextContents()).slice(0,4),[segment.start,segment.end,segment.duration,String(segment.detectedAtFrame)]);
  }
  const csvPending=page.waitForEvent('download');await candidates.locator('[data-csv="segments"]').click();
  const csvFile=path.join(dir,'eight-static.csv');await(await csvPending).saveAs(csvFile);assert.equal((await readFile(csvFile,'utf8')).trim().split('\r\n').length,9);
  const exported=path.join(dir,'report.json'),portable=await download(page,'#inspect-export',exported);assert.deepEqual(portable.results[0].report,report);
  await importReport(page,exported);assert.equal(await rows.count(),0);assert.equal(await host.locator('canvas').count(),1);
  await host.locator('#repeat-overview [data-field="x-scale"]').selectOption('manual');
  await host.locator('#repeat-overview [data-field="from"]').fill('28.25');await host.locator('#repeat-overview [data-field="to"]').fill('28.75');await host.locator('#repeat-overview [data-op="apply"]').click();
  assert.equal(Number(await host.locator('#repeat-overview [data-field="to"]').inputValue())-Number(await host.locator('#repeat-overview [data-field="from"]').inputValue()),.5,'time coordinates retain subsecond inspection');
  await canvas.hover({position:await repeatPosition(page,28.5)});assert.equal(await repeatField(page,'静止候选').innerText(),'8 / 8');
  await page.setViewportSize({width:390,height:844});assert.equal(await host.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await host.screenshot({path:path.join(dir,'eight-static-integrated-mobile.png')});
});
scenario('[repeat-analysis] low-change candidate shading never adds to exact duplicate counts',async({page,app,dir})=>{
  const raw=path.join(dir,'changing-16.raw'),file=path.join(dir,'changing-16.nut'),frames=[];
  for(let i=0;i<48;i++){const frame=Buffer.alloc(32*32*2);for(let j=0;j<frame.length;j+=2)frame.writeUInt16LE(i,j);frames.push(frame);}
  await writeFile(raw,Buffer.concat(frames));await run(FF,['-v','error','-y','-f','rawvideo','-pixel_format','gray16le','-video_size','32x32','-framerate','12','-i',raw,'-c:v','rawvideo',file]);
  await preview(page,file);await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();await page.locator('#repeat-enabled').check();await enableFreeze(page);
  const {report}=await runTask(page,app,'#enqueue-analyze'),r=report.repeatAnalysis;
  assert.equal(r.exact.duplicates,0);assert.equal(r.freeze.status,'complete',r.freeze.reason);assert.equal(r.freeze.segments.length,1);
  await page.locator('#repeat-overview canvas').hover({position:await repeatPosition(page,1)});
  assert.equal(await repeatField(page,'精确重复次数').innerText(),'0');assert.equal(await repeatField(page,'静止候选').innerText(),'1 / 1');assert.equal(await repeatField(page,'结束（s）').innerText(),'未报告（开放）');
});
scenario('[table-scrolling] actual frame records scroll under fixed headers, page independently and export every row',async({page,app,dir})=>{
  const file=path.join(dir,'long-list.nut');await run(FF,['-v','error','-y','-f','lavfi','-i','testsrc2=size=32x32:rate=24:duration=6','-c:v','rawvideo',file]);
  await preview(page,file);const {report}=await runTask(page,app,'#enqueue-analyze');assert.equal(report.frames.length,144);
  await page.getByText('逐帧列表 / CSV',{exact:true}).click();
  const viewport=page.locator('#frames > .table-wrap'),header=viewport.locator('th').first();await viewport.scrollIntoViewIfNeeded();
  const initial=await header.boundingBox(),height=(await viewport.boundingBox()).height;
  assert.ok(height<=421);assert.equal(await viewport.locator('tbody tr').count(),100);
  await viewport.hover();await page.mouse.wheel(0,700);await page.waitForFunction(()=>document.querySelector('#frames > .table-wrap').scrollTop>100);
  assert.ok(Math.abs((await header.boundingBox()).y-initial.y)<2,'column titles remain at the scroll region top');
  await viewport.screenshot({path:path.join(dir,'frame-list-scrolling.png')});
  await page.locator('#next').click();assert.equal(await viewport.locator('tbody tr').count(),44);assert.equal(await viewport.evaluate(el=>el.scrollTop),0);
  const pending=page.waitForEvent('download');await page.locator('#csv').click();const out=path.join(dir,'all-frames.csv');await(await pending).saveAs(out);
  const lines=(await readFile(out,'utf8')).trim().split('\n');assert.equal(lines.length,145);assert.equal(lines.at(-1).split(',')[0],'143');
  await page.setViewportSize({width:390,height:844});assert.ok((await viewport.boundingBox()).height<=421);assert.equal(await page.locator('#inspect-details').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
});
scenario('[repeat-analysis] default analysis exposes one evidence panel and omits unrequested freeze screening',async({page,app,dir})=>{
  await preview(page,media.sitiSource);await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();await page.locator('#repeat-enabled').check();
  assert.equal(await page.locator('#freeze-enabled').isVisible(),true,'screening settings start expanded');
  assert.equal(await page.locator('#freeze-enabled').isChecked(),false,'screening still requires explicit selection');
  const {report}=await runTask(page,app,'#enqueue-analyze');assert.equal(report.repeatAnalysis.freeze.status,'not-requested');
  const host=page.locator('#repeat-result');
  assert.deepEqual(await host.locator('#repeat-evidence > summary, #repeat-review > summary').allTextContents(),['检测明细与导出','原帧复核']);
  const layout=await host.evaluate(el=>{
    const heading=el.querySelector('h3').getBoundingClientRect(),canvas=el.querySelector('#repeat-overview canvas').getBoundingClientRect();
    return {beforeCanvas:canvas.top-heading.top,numberFont:getComputedStyle(el.querySelector('.repeat-cards strong')).fontSize,
      statistics:[...el.querySelectorAll('.repeat-statistics > p')].map(p=>({id:p.id,height:p.getBoundingClientRect().height,margin:getComputedStyle(p).margin})),
      cardsHeight:el.querySelector('.repeat-cards').getBoundingClientRect().height,
      blocks:[...el.querySelector('.report-section-body').children].slice(0,7).map(node=>({
        tag:node.tagName,id:node.id,className:node.className,top:node.getBoundingClientRect().top-heading.top,
        width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height,
        margin:getComputedStyle(node).margin,gap:getComputedStyle(node).gap,display:getComputedStyle(node).display}))};
  });
  await writeFile(path.join(dir,'repeat-default-layout.json'),JSON.stringify(layout));
  assert.ok(parseFloat(layout.numberFont)>=23,'primary measured values keep their original visual prominence');
  assert.ok(layout.beforeCanvas<230,'normal metadata and method paragraphs do not push the chart down '+JSON.stringify(layout));
  await singleRow(host.locator('.repeat-cards > .card'),4);
  assert.equal(await host.locator('#repeat-freeze').count(),0);assert.doesNotMatch(await host.textContent(),/静止筛查|持续静止候选|本次未选择/);
  assert.equal(await host.locator('#repeat-summary').isVisible(),false);
  assert.equal(await host.locator('.repeat-statistics').isVisible(),false);
  assert.match(await host.locator('#repeat-adjacent-count').textContent(),/相邻精确重复 0 帧/);
  assert.equal(await host.locator('#repeat-effective-frame-rate span').count(),1,'zero deductions are available in details without repeating them on the card');
  assert.doesNotMatch(await host.locator('#repeat-summary').innerText(),/比较 11/);
  assert.equal(await host.locator('#repeat-review').evaluate(el=>el.open),false);
  await host.evaluate(el=>scrollTo(0,Math.max(0,scrollY+el.querySelector('h3').getBoundingClientRect().top-360)));
  const top=await host.evaluate(el=>{
    const section=el.getBoundingClientRect(),heading=el.querySelector('h3').getBoundingClientRect(),canvas=el.querySelector('#repeat-overview canvas').getBoundingClientRect();
    return {x:section.left,y:heading.top,width:section.width,height:canvas.top-heading.top};
  });
  await page.screenshot({path:path.join(dir,'repeat-default-top.png'),clip:top});
  await host.screenshot({path:path.join(dir,'repeat-results-default.png')});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await host.locator('#repeat-interpretation').isVisible(),false);
  assert.match(await host.locator('#repeat-adjacent-count strong').getAttribute('title'),/不能据此认定录制故障/);
  assert.equal(await host.locator('#repeat-differences').isVisible(),false);
  assert.match(await host.locator('#repeat-constant-summary').textContent(),/0 段/,'zero continuous holds remain an explicit measured result');
  assert.equal(await host.evaluate(el=>el.scrollWidth>el.clientWidth),false,'collapsed technical content does not overflow the narrow result');
  await page.locator('#toggle-island').click();
  await host.locator('.repeat-cards').screenshot({path:path.join(dir,'repeat-summary-mobile.png')});
  await host.screenshot({path:path.join(dir,'repeat-results-default-mobile.png')});
  await page.setViewportSize({width:1440,height:900});
  await host.locator('#repeat-evidence > summary').click();await host.locator('[data-rows="frames"] tbody tr').first().waitFor();
  assert.equal(await host.locator('#repeat-differences').isVisible(),true);
  assert.equal(await host.locator('[data-rows="frames"] tbody tr').count(),12);
});
scenario('[repeat-analysis] one native 16-bit code difference is nonzero and legacy imports retain fingerprint wording',async({page,app,dir})=>{
  const a=Buffer.alloc(35*33*2),b=Buffer.from(a);b.writeUInt16LE(1,b.length-2);
  const c=Buffer.from(b);c.writeUInt16LE(3,c.length-2);
  const raw=path.join(dir,'one-code.raw'),file=path.join(dir,'one-code.nut');await writeFile(raw,Buffer.concat([a,a,b,b,c,a]));
  await run(FF,['-v','error','-y','-f','rawvideo','-pixel_format','gray16le','-video_size','35x33','-framerate','1','-i',raw,'-c:v','rawvideo','-threads:v','1',file]);
  await preview(page,file);await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();await page.locator('#repeat-enabled').check();
  const exactToggle=page.locator('#exact-frame-rate-enabled'),approximateToggle=page.locator('#approximate-frame-rate-enabled');
  const host=page.locator('#repeat-result');
  assert.equal(await exactToggle.isChecked(),true);
  assert.equal(await approximateToggle.isChecked(),true);
  assert.equal(await page.locator('#repeat-options').getByRole('checkbox').count(),3);
  assert.equal(await page.locator('#repeat-options').getByRole('combobox').count(),0);
  await approximateToggle.uncheck();
  assert.equal(await exactToggle.isChecked(),true);
  const {report:exactOnly}=await runTask(page,app,'#enqueue-analyze');
  assert.equal(exactOnly.repeatAnalysis.effectiveFrameRate.fps,4/6);
  assert.equal(Object.hasOwn(exactOnly.repeatAnalysis,'approximateEffectiveFrameRate'),false);
  assert.deepEqual(await host.locator('.repeat-cards > .card strong').allTextContents(),['1 fps','0.66666667 fps','未保存','3 / 6']);
  assert.equal(await host.locator('#repeat-original-cadence').innerText(),'CFR');

  await approximateToggle.check();
  await exactToggle.uncheck();
  assert.equal(await approximateToggle.isChecked(),true);
  const {report}=await runTask(page,app,'#enqueue-analyze'),r=report.repeatAnalysis;
  assert.equal(r.approximateEffectiveFrameRate.fps,1/6);
  assert.equal(Object.hasOwn(r,'effectiveFrameRate'),false);
  assert.equal(r.exact.duplicates,2);assert.deepEqual(r.differenceSummary.counts,{equal:2,'one-code':1,'two-codes':1,larger:1});
  assert.equal(r.duplicateFingerprintFrames,3);
  assert.equal(r.nonAdjacentFingerprintRuns,1);
  assert.deepEqual(await host.locator('.repeat-cards > .card strong').allTextContents(),['1 fps','未保存','0.16666667 fps','3 / 6']);
  assert.match(await host.locator('#repeat-non-adjacent').textContent(),/非相邻同指纹复现 1 段/);
  const exported=path.join(dir,'current-report.json');
  assert.deepEqual((await download(page,'#inspect-export',exported)).results[0].report,report);
  const jobsBeforeImport=(await app.request('status')).jobs.length;
  await importReport(page,exported);
  assert.deepEqual(await host.locator('.repeat-cards > .card strong').allTextContents(),['1 fps','未保存','0.16666667 fps','3 / 6']);
  assert.equal((await app.request('status')).jobs.length,jobsBeforeImport);
  assert.equal(await host.locator('#repeat-approximate-effective-frame-rate span').getAttribute('title'),'静止检测均差阈值 0.001');
  assert.match(await host.locator('#repeat-approximate-count').textContent(),/相邻近似判重扣除 5 帧 · 静止检测均差阈值 0\.001/);
  assert.equal(await host.locator('#repeat-evidence').evaluate(el=>el.open),false);
  assert.equal(await host.locator('#repeat-differences').isVisible(),false);
  assert.deepEqual(await host.locator('#repeat-differences dt').allTextContents(),['逐值相等','最大差 1 码值','最大差 2 码值','最大差超过 2 码值']);
  assert.deepEqual(await host.locator('#repeat-differences dd').allTextContents(),['2 次','1 次','1 次','1 次']);
  await host.locator('#repeat-evidence > summary').click();await host.locator('[data-rows="frames"] tbody tr').first().waitFor();
  assert.equal(await host.locator('#repeat-differences').isVisible(),true);
  const row=await host.locator('[data-rows="frames"] tbody tr').nth(2).locator('td').allTextContents();
  assert.deepEqual(row.slice(5,9),['否','1','1','1']);
  const older=structuredClone(report);
  older.producer.applicationVersion='0.3.1';
  delete older.repeatAnalysis.effectiveFrameRate;
  delete older.repeatAnalysis.approximateEffectiveFrameRate;
  delete older.repeatAnalysis.duplicateFingerprintFrames;
  delete older.repeatAnalysis.nonAdjacentFingerprintRuns;
  const olderFile=path.join(dir,'older-method-2.json');
  await saveImportFixture(olderFile,older);
  await importReport(page,olderFile);
  assert.equal(await host.locator('#repeat-effective-frame-rate strong').innerText(),'0.66666667 fps');
  assert.equal(await host.locator('#repeat-original-cadence').innerText(),'CFR');
  const countCard=host.locator('#repeat-full-clip-duplicate-frames');
  assert.equal(await countCard.locator('strong').innerText(),'3 / 6');
  assert.equal(await countCard.locator('.repeat-count-percent').innerText(),'50%');
  assert.equal(await countCard.locator(':scope > span').last().innerText(),'由报告复算');
  const desktopViewport=page.viewportSize();
  for(const viewport of [desktopViewport,{width:390,height:844}]){
    await page.setViewportSize(viewport);
    const aligned=await countCard.evaluate(card=>{
      const value=card.querySelector('strong').getBoundingClientRect();
      const percent=card.querySelector('.repeat-count-percent').getBoundingClientRect();
      const source=card.lastElementChild.getBoundingClientRect();
      return percent.left>=value.right&&Math.abs(value.bottom-percent.bottom)<1&&source.top>=percent.bottom&&card.scrollWidth<=card.clientWidth;
    });
    assert.equal(aligned,true,'the percentage sits to the right of the value, bottom-aligned above the provenance note');
    const cadenceAligned=await host.locator('#repeat-original-frame-rate').evaluate(card=>{
      const value=card.querySelector('strong').getBoundingClientRect();
      const cadence=card.querySelector('#repeat-original-cadence').getBoundingClientRect();
      return cadence.left>=value.right&&Math.abs(value.bottom-cadence.bottom)<1&&card.scrollWidth<=card.clientWidth;
    });
    assert.equal(cadenceAligned,true,'the original timing label is bottom-aligned at the right of the average frame rate');
  }
  await page.setViewportSize(desktopViewport);
  assert.equal(await host.locator('#repeat-approximate-effective-frame-rate strong').innerText(),'0.16666667 fps');
  for(const id of ['repeat-effective-frame-rate','repeat-approximate-effective-frame-rate']){
    const note=host.locator(`#${id} strong + span`);
    assert.equal(await note.isVisible(),true);
    assert.equal(await note.innerText(),'由报告复算');
  }
  assert.equal(await host.getByRole('button',{name:/复算/}).count(),0);
  assert.match(await host.locator('#repeat-approximate-count').textContent(),/相邻近似判重扣除 5 帧/);
  const olderRestored=await download(page,'#inspect-export',path.join(dir,'older-method-2-restored.json'));
  assert.deepEqual(olderRestored.results[0].report,older);
  assert.equal((await app.request('status')).jobs.length,jobsBeforeImport);
  const legacy=structuredClone(report);legacy.repeatAnalysis.configurationVersion=1;legacy.repeatAnalysis.algorithm='FFmpeg/rawvideo/framehash/SHA256';
  for(const key of ['differenceConfiguration','differenceSummary','constant','sourceClassification','tools','effectiveFrameRate','approximateEffectiveFrameRate','nonAdjacentFingerprintRuns','duplicateFingerprintFrames'])delete legacy.repeatAnalysis[key];delete legacy.repeatAnalysis.source.contentSha256;
  // A legacy report can carry estimated stream rates that disagree with its saved PTS.
  // These frame starts fit a 7.5-tick period at the exact rounding boundary.
  const legacyRepeat=legacy.repeatAnalysis,quantizedBoundaries=[1,8,16,24,31,38,46];
  const legacyStream=legacy.raw.streams.find(stream=>stream.index===legacy.stream);
  legacyStream.time_base=legacyRepeat.timeBase='1/1000';
  for(const [i,f] of legacyRepeat.frames.entries()){
    delete f.equalPrevious;delete f.difference;
    f.pts=f.bestEffortPts=String(quantizedBoundaries[i]);
    f.duration=String(quantizedBoundaries[i+1]-quantizedBoundaries[i]);
  }
  legacyRepeat.exact=repeatExactSummary(legacyRepeat.frames);
  legacyRepeat.timeline=repeatTimeline(legacyRepeat.frames,legacyRepeat.timeBase,legacyRepeat.gridRates);
  assert.ok(legacyRepeat.timeline.grids.length&&legacyRepeat.timeline.grids.every(grid=>grid.status==='incompatible'));
  const saved=path.join(dir,'legacy.json');await saveImportFixture(saved,legacy);await importReport(page,saved);
  assert.equal(await host.locator('#repeat-original-cadence').innerText(),'与 CFR 相容');
  assert.match(await host.textContent(),/旧方法版本 1.*未进行逐值确认/);assert.doesNotMatch(await host.textContent(),/相邻帧最大样本差分布/);
  assert.equal(await host.locator('#repeat-effective-frame-rate strong').innerText(),'未保存');
  assert.equal(await host.locator('#repeat-approximate-effective-frame-rate strong').innerText(),'未保存');
  assert.equal(await host.locator('#repeat-constant-summary').count(),0,'legacy reports do not invent a measured constant-interval count');
  assert.match(await host.locator('#repeat-summary').innerText(),/旧版指纹比较，未进行逐值确认/);
  assert.equal(await host.locator('#repeat-summary').isVisible(),true,'legacy method limitations must remain visible');
  await writeFile(path.join(dir,'report.json'),JSON.stringify(report));
});
async function enableFreeze(page){
  await page.locator('#freeze-enabled').check();
}
async function preview(page,file=media.source){
  const response=page.waitForResponse(r=>r.url().endsWith('/api/probe')&&r.request().method()==='POST');
  await page.locator('#file').fill(file);
  const report=reportFromPortable(await(await response).json());
  await page.waitForFunction(()=>!document.querySelector('#stream').disabled);
  await page.locator('#inspect-details').getByRole('heading',{name:'文件基本信息',exact:true}).waitFor();
  const basic=page.locator('#inspect-details .basic-info-body');
  assert.equal(await basic.evaluate(el=>el.open),false,'file preview starts with collapsed basic information');
  await basic.locator(':scope > summary').click();
  assert.equal(report.type,'inspect');return report;
}
async function runTask(page,app,button){
  const response=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');
  await page.locator(button).click();const job=await(await response).json();
  if(button==='#enqueue-analyze'&&!(await app.request('status')).queueRunning)await page.locator('#queue-start').click();
  const done=await waitForJob(app.request,job.id);
  assert.equal(done.status,'done',JSON.stringify(done));
  if(button==='#enqueue-analyze'){
    await page.waitForFunction(id=>document.querySelector('#inspect-result').dataset.reportOwner===id,job.id);
  }
  else {
    const mode=button.includes('trial')?'trial':'compare';
    await page.waitForFunction(({mode,id})=>document.querySelector('#'+mode+'-result').dataset.reportOwner===id,{mode,id:job.id});
    assert.equal(await page.locator('#'+mode+'-details > .section > .report-section-body[open]').count(),0,'report panels start collapsed');
    await openComparisonPanels(page);
  }
  const report=await app.request(`jobs/${job.id}/report`);
  if(button==='#enqueue-analyze')assert.ok(await page.locator('#inspect-details > .section > .report-section-body').evaluateAll((panels,targets)=>panels.every(panel=>panel.open===(targets[panel.parentElement.dataset.analysisTarget]===true)),report.analysisTargets),'only this completed task’s selected analysis panels expand');
  return {job:done,report};
}
async function download(page,button,file){
  const pending=page.waitForEvent('download');await page.locator(button).click();
  const downloaded=await pending;
  assert.match(downloaded.suggestedFilename(),/-\d{8}T\d{6}Z(?:-\d+)?\.json$/);
  const stamp=downloaded.suggestedFilename().match(/(\d{8}T\d{6}Z)(?:-\d+)?\.json$/)[1];
  const instant=Date.parse(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,'$1-$2-$3T$4:$5:$6Z'));
  assert.ok(Math.abs(Date.now()-instant)<60000,'download filename must represent UTC regardless of the browser timezone');
  await downloaded.saveAs(file);const text=await readFile(file,'utf8');assert.equal(text.includes('\n'),false);assert.equal(JSON.parse(text).formatVersion,'0.5');
  const decoded=parsePortable(text);assert.equal(downloaded.suggestedFilename(),portableFilename(decoded.results,decoded.plans,stamp));return decoded;
}
async function analyze(page,app){await preview(page);await page.locator('#bitrate-enabled').check();return runTask(page,app,'#enqueue-analyze')}
scenario('[section-folding] all result panels fold natively and preserve charts, warnings, navigation and exported evidence',async({page,app,dir})=>{
  await preview(page,media.sitiSource);await page.locator('#complexity').check();
  await page.locator('#bitrate-enabled').check();await page.locator('#repeat-enabled').check();
  const {report,job}=await runTask(page,app,'#enqueue-analyze');assert.equal(report.content.available,true,report.content.reason);
  assert.deepEqual(report.analysisTargets,{frames:true,bitrate:true,complexity:true,repeat:true});
  assert.equal(report.content.execution.requestedDevice,'gpu','default submission requests GPU and retains the backend CPU fallback');
  const root=page.locator('#inspect-details'),panels=root.locator(':scope > .section > .report-section-body');
  assert.equal(await panels.count(),await root.locator(':scope > .section').count());
  assert.ok(await panels.count()>=7);
  assert.ok(await panels.evaluateAll(items=>items.every(item=>item.open===!!item.parentElement.dataset.analysisTarget)));
  const frame=root.locator(':scope > .section').filter({has:page.getByRole('heading',{name:'帧结构与 GOP',exact:true})});
  const frameBody=frame.locator(':scope > .report-section-body'),canvas=await frame.locator('#frame-plot canvas').elementHandle();
  await frame.locator('#frame-plot [data-field="x-scale"]').selectOption('manual');
  await frame.locator('#frame-plot [data-field="from"]').fill('0.2');await frame.locator('#frame-plot [data-field="to"]').fill('0.6');
  await frame.locator('#frame-plot [data-op="apply"]').click();await setYBounds(page,'#frame-plot',.1,2);
  const view=()=>frame.locator('#frame-plot [data-field]').evaluateAll(items=>items.map(item=>[item.dataset.field,item.value]));
  const before=await view();
  for(let i=0;i<await panels.count();i++)if(await panels.nth(i).evaluate(el=>el.open))await panels.nth(i).locator(':scope > summary').click();
  assert.ok((await panels.evaluateAll(items=>items.map(item=>item.open))).every(open=>!open));
  assert.ok(await frame.evaluate(el=>el.getBoundingClientRect().height<70),'a folded panel uses compact vertical padding');
  assert.equal(await frame.locator('h3').evaluate(el=>getComputedStyle(el).fontSize),'15px','folding keeps the original heading size');
  assert.equal(await frame.locator('#frame-plot canvas').isVisible(),false);
  const siti=root.locator(':scope > .section').filter({has:page.getByRole('heading',{name:'SI/TI 内容复杂度',exact:true})});
  assert.equal(await siti.locator('#siti-scene-note').isVisible(),false,'scene context follows the hidden SI/TI result');
  assert.ok(await panels.evaluateAll(items=>items.every(item=>item.querySelector(':scope > summary').textContent===item.querySelector(':scope > summary > h3').textContent)),'major headings contain only the panel name');
  const closedHeights=await panels.evaluateAll(items=>items.map(item=>item.parentElement.getBoundingClientRect().height));
  assert.ok(Math.max(...closedHeights)-Math.min(...closedHeights)<2,'normal folded panels use the same compact row height');
  await page.setViewportSize({width:390,height:844});
  assert.equal(await root.evaluate(el=>el.scrollWidth<=el.clientWidth),true,'collapsed report panels fit a narrow viewport');
  await root.screenshot({path:path.join(dir,'report-panels-collapsed-mobile.png')});
  await page.setViewportSize({width:1440,height:1400});
  await root.screenshot({path:path.join(dir,'report-panels-collapsed.png')});
  await page.locator('.floating-nav a').filter({hasText:'帧结构与 GOP'}).click();
  assert.equal(await frameBody.evaluate(el=>el.open),true,'sidebar navigation expands the target');
  await page.waitForFunction(()=>{
    const canvas=document.querySelector('#frame-plot canvas');return canvas.clientWidth>100&&canvas.width===Math.floor(canvas.clientWidth*devicePixelRatio)&&canvas.height===Math.floor(canvas.clientHeight*devicePixelRatio);
  });
  assert.equal(await canvas.evaluate(el=>el===document.querySelector('#frame-plot canvas')),true,'expansion reuses the original chart');
  assert.deepEqual(await view(),before,'locked Y and custom X survive folding');
  await siti.locator(':scope > .report-section-body > summary').focus();await page.keyboard.press('Enter');
  assert.equal(await siti.locator('.report-section-body').evaluate(el=>el.open),true);
  assert.equal(await siti.locator('#si canvas').isVisible(),true);
  assert.equal(await siti.locator('#siti-scene-note').isVisible(),true,'scene limitation remains visible whenever SI/TI results are shown');
  await page.locator('[data-mode="compare"]').click();await page.locator('[data-mode="inspect"]').click();
  await page.locator(`[data-result-open="${job.id}"]`).click();
  assert.equal(await frameBody.evaluate(el=>el.open),true);
  assert.equal(await root.locator('.basic-info-body').evaluate(el=>el.open),false,'same-report selection and tabs keep fold state');
  const file=path.join(dir,'report.json'),exported=await download(page,'#inspect-export',file);assert.deepEqual(exported.results[0].report,report);
  await importReport(page,file);assert.ok(await panels.evaluateAll(items=>items.every(item=>item.open===!!item.parentElement.dataset.analysisTarget)),'a newly opened report expands only selected analysis panels');
  await page.locator('[data-mode="compare"]').click();await page.locator('#reference').fill(media.sitiSource);
  await page.locator('#candidate').fill(media.sitiSource);await page.locator('#confirm').check();await runTask(page,app,'#compare');
  assert.equal(await page.locator('#compare-details > .section > .report-section-body').count(),await page.locator('#compare-details > .section').count());
});

scenario('[report-layout] current report remains identifiable across views, imports, removal and native basic-info folding',async({page,app,dir})=>{
  await page.locator('#complexity').uncheck();
  const first=await analyze(page,app),button=id=>page.locator(`[data-result-open="${id}"]`);
  assert.equal(await button(first.job.id).getAttribute('aria-current'),'true');
  assert.equal(await button(first.job.id).textContent(),'正在查看');
  assert.equal(await page.locator('#result-list .is-current-report').count(),1);
  assert.match(await page.locator('#inspect-report-context').textContent(),new RegExp(path.basename(media.source).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  const basic=page.locator('.basic-info-body'),canvas=await page.locator('#frame-plot canvas').elementHandle();
  assert.equal(await basic.evaluate(el=>el.open),false);
  assert.equal(await page.locator('[data-track-main]').isVisible(),false);
  assert.equal(await basic.locator(':scope > summary').isVisible(),true);
  await button(first.job.id).click();
  assert.equal(await canvas.evaluate(el=>el===document.querySelector('#frame-plot canvas')),true,'reopening the current report preserves chart state');
  assert.equal(await basic.evaluate(el=>el.open),false,'reopening the current report preserves its folded basic information');
  await page.locator('[data-mode="compare"]').click();
  assert.equal(await page.locator('#result-list [aria-current="true"]').count(),0);
  await page.locator('[data-mode="inspect"]').click();
  assert.equal(await button(first.job.id).getAttribute('aria-current'),'true');
  assert.equal(await basic.evaluate(el=>el.open),false);
  await basic.locator(':scope > summary').focus();await page.keyboard.press('Enter');
  assert.equal(await basic.evaluate(el=>el.open),true,'native disclosure remains keyboard accessible');
  const frameSection=page.locator('#inspect-details > .section').filter({has:page.locator('h3',{hasText:'帧结构与 GOP'})});
  assert.equal(await page.locator('#inspect-details > .cards').count(),0);
  assert.deepEqual(await frameSection.locator('.report-metrics dt').allTextContents(),['显示帧数','视频包数据量','GOP / 关键帧区间','非递增时间戳']);
  assert.deepEqual(await frameSection.locator('.report-metrics dd').allTextContents(),[String(first.report.frames.length),formatBytes(first.report.packets.bytes),String(first.report.coding.gops.length),String(first.report.summary.nonIncreasing)]);
  assert.ok((await frameSection.locator('.report-metrics').boundingBox()).height<60);
  await frameSection.locator('.report-metrics').screenshot({path:path.join(dir,'frame-metrics-compact.png')});
  await page.locator('#bitrate-enabled').uncheck();const second=await runTask(page,app,'#enqueue-analyze');
  assert.equal(await button(first.job.id).getAttribute('aria-current'),null);
  assert.equal(await button(second.job.id).getAttribute('aria-current'),'true','same filenames do not confuse the selected result');
  await button(first.job.id).click();
  await page.waitForFunction(id=>document.querySelector('#inspect-result').dataset.reportOwner===id,first.job.id);
  assert.equal(await button(first.job.id).getAttribute('aria-current'),'true');
  const exported=await download(page,'#inspect-export',path.join(dir,'layout-roundtrip.json'));assert.deepEqual(exported.results[0].report,first.report);
  await importReport(page,path.join(dir,'layout-roundtrip.json'));
  const current=page.locator('#result-list [aria-current="true"]');let importedId=await current.getAttribute('data-result-open');
  assert.ok(importedId.startsWith('imported-'));
  assert.equal(await page.locator('#inspect-result').getAttribute('data-report-owner'),importedId);
  await page.locator('#import-results-mode').selectOption('replace');
  await importReport(page,path.join(dir,'layout-roundtrip.json'));
  const replacedId=importedId;importedId=await current.getAttribute('data-result-open');
  assert.notEqual(importedId,replacedId);assert.equal(await button(replacedId).count(),0);
  assert.equal(await page.locator('#inspect-result').getAttribute('data-report-owner'),importedId);
  await page.locator('#result-list').screenshot({path:path.join(dir,'current-report.png')});
  await page.locator('[data-basic-info]').screenshot({path:path.join(dir,'basic-info-collapsed.png')});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await frameSection.locator('.report-metrics').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.locator(`[data-result-remove="${importedId}"]`).click();
  assert.equal(await page.locator('#result-list [aria-current="true"]').count(),0);
  assert.equal(await page.locator('#inspect-result').isVisible(),false);
});
scenario('[analysis-notes] measured methods collapse by module while current scene warnings and exported evidence remain intact',async({page,app,dir})=>{
  await preview(page,media.sitiSource);
  await page.locator('#complexity').check();await page.locator('#bitrate-enabled').check();
  const {report}=await runTask(page,app,'#enqueue-analyze');
  assert.equal(report.content.available,true,report.content.reason);
  const groups=analysisNoticeGroups(report);
  assert.ok(groups.siti.length>=5);assert.equal(groups.frames.length,2);assert.equal(groups.bitrate.length,1);assert.equal(groups.metadata.length,1);
  for(const text of [...groups.siti,...groups.frames,...groups.bitrate,...groups.metadata]){
    const paragraph=page.locator('#inspect-details p').filter({hasText:text});
    assert.ok(await paragraph.count()>0,'fixed explanation must remain available');
    assert.equal(await paragraph.first().isVisible(),false,'fixed explanation starts collapsed');
  }
  for(const text of groups.sitiWarnings.filter(text=>text!==unconfirmedSceneNote))assert.equal(await page.locator('#inspect-details .notice').filter({hasText:text}).isVisible(),true);
  const siti=page.locator('#inspect-details > .section').filter({has:page.locator('h3',{hasText:'SI/TI 内容复杂度'})});
  assert.equal(await siti.locator('#siti-scene-note').innerText(),'场景边界未确认，剪辑点可能影响 TI。');
  assert.equal(await siti.locator('p').filter({hasText:unconfirmedSceneNote}).isVisible(),false,'the complete scene explanation starts in method details');
  await siti.locator('.analysis-explanation > summary').click();
  assert.equal(await siti.locator('p').filter({hasText:analysisNotes.siti[0]}).isVisible(),true);
  assert.equal(await siti.locator('p').filter({hasText:unconfirmedSceneNote}).isVisible(),true);
  await siti.locator('.analysis-explanation > summary').click();
  const exported=await download(page,'#inspect-export',path.join(dir,'report.json'));
  assert.deepEqual(exported.results[0].report,report,'presentation cannot rewrite notes, warnings, numerical values or report evidence');
  await importReport(page,path.join(dir,'report.json'));
  assert.equal(await page.locator('#inspect-details p').filter({hasText:analysisNotes.siti[0]}).isVisible(),false);
  await siti.screenshot({path:path.join(dir,'analysis-notes-collapsed.png')});
  const untimed=path.join(dir,'without-packet-timestamps.h264');
  await run(FF,['-v','error','-y','-i',media.sitiSource,'-map','0:v','-c:v','copy','-bsf:v','h264_mp4toannexb',untimed]);
  await page.locator('#complexity').uncheck();
  await preview(page,untimed);
  const limited=await runTask(page,app,'#enqueue-analyze');
  assert.equal(limited.report.packets.bitrateCurve.status,'unavailable');
  assert.equal(await page.locator('#bitrate-optional').evaluate(el=>el.open),true);
  for(const reason of limited.report.packets.bitrateCurve.reasons){
    assert.equal(await page.locator('#inspect-details .notice').filter({hasText:`窗口码率不可计算：${reason}`}).isVisible(),true,'actual limitations remain visible while curves are collapsed');
  }
});
scenario('[analysis-targets] automatic preview and independent targets follow the queue workflow and survive import',async({page,app,dir})=>{
  await singleRow(page.locator('.analysis-target-grid > .analysis-target'),4);
  await page.locator('.analysis-target-grid').screenshot({path:path.join(dir,'analysis-targets-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.locator('.analysis-target-grid').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.locator('.analysis-target-grid').screenshot({path:path.join(dir,'analysis-targets-mobile.png')});
  await page.setViewportSize({width:1440,height:900});
  assert.equal(await page.locator('#frame-analysis').isChecked(),true);
  assert.equal(await page.locator('#bitrate-enabled').isChecked(),true);
  assert.equal(await page.locator('#complexity').isChecked(),true);
  assert.equal(await page.locator('#repeat-enabled').isChecked(),true);
  assert.equal(await page.locator('#bitrate-options').isVisible(),true);
  assert.equal(await page.locator('#siti-settings').isVisible(),true);
  assert.equal(await page.locator('#siti-device').inputValue(),'gpu');
  assert.equal(await page.locator('#siti-workers').isDisabled(),true);
  assert.equal(await page.locator('#analyze').count(),0);
  assert.equal(await page.locator('#inspect').isVisible(),false);
  await preview(page,media.sitiSource);
  assert.equal((await app.request('status')).jobs.length,0,'automatic preview must not start or enqueue analysis');
  await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').uncheck();
  await page.locator('#repeat-enabled').uncheck();
  await page.locator('#frame-analysis').uncheck();
  assert.equal(await page.locator('#enqueue-analyze').isDisabled(),true);
  await page.locator('#frame-analysis').check();
  const frames=await runTask(page,app,'#enqueue-analyze');
  assert.deepEqual(frames.report.analysisTargets,{frames:true,bitrate:false,complexity:false});
  assert.equal(frames.report.packets.bitrateCurve,undefined);
  assert.deepEqual(frames.report.packets.bins,[]);
  assert.equal(await page.locator('#bitrate-optional').count(),0);
  assert.equal(await page.locator('#frame-plot canvas').count(),1);

  if(await page.locator('#queue-pause').isEnabled())await page.locator('#queue-pause').click();
  await page.locator('#frame-analysis').uncheck();await page.locator('#bitrate-enabled').check();
  await page.locator('#bitrate-window').selectOption('1000');
  const queued=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');
  await page.locator('#enqueue-analyze').click();const job=await(await queued).json();
  assert.equal((await app.request('jobs/'+job.id)).status,'queued');
  await page.locator('#bitrate-enabled').uncheck();await page.locator('#complexity').check();
  assert.equal(await page.locator('#bitrate-options').isVisible(),false);
  assert.equal(await page.locator('#bitrate-window').isDisabled(),true);
  assert.equal(await page.locator('#siti-settings').isVisible(),true);
  assert.equal(await page.locator('.siti-device-row #siti-gpu-recheck').isVisible(),true);
  assert.equal(await page.locator('#siti-settings details[open]').count(),0);
  const plan=(await app.request('plans')).plans[0].input;
  assert.equal(plan.bitrate,true);assert.equal(plan.bitrateWindowMs,1000);assert.equal(plan.complexity,false);
  await page.locator('#queue-start').click();assert.equal((await waitForJob(app.request,job.id)).status,'done');
  await page.waitForFunction(id=>document.querySelector('#inspect-result').dataset.reportOwner===id,job.id);
  const bitrate=await app.request(`jobs/${job.id}/report`);
  assert.deepEqual(bitrate.analysisTargets,{frames:false,bitrate:true,complexity:false});
  assert.equal(bitrate.frames,undefined);assert.equal(bitrate.packets.bitrateCurve.windowMs,1000);
  assert.equal(await page.locator('#frame-plot').count(),0);assert.equal(await page.locator('#bitrate-optional').count(),1);
  const curveFile=path.join(dir,'curve-only.json');await saveImportFixture(curveFile,bitrate);await importReport(page,curveFile);
  assert.equal(await page.locator('#bitrate-optional').evaluate(el=>el.open),true);assert.equal(await page.locator('#bitrate canvas').isVisible(),true);

  const siti=await runTask(page,app,'#enqueue-analyze');
  assert.deepEqual(siti.report.analysisTargets,{frames:false,bitrate:false,complexity:true});
  assert.equal(siti.report.content.available,true,siti.report.content.reason);
  assert.equal(siti.report.packets,undefined);assert.equal(siti.report.coding,undefined);
  assert.equal(await page.locator('#frame-plot').count(),0);assert.equal(await page.locator('#bitrate').count(),0);
  assert.equal(await page.locator('#si canvas').count(),1);
  const sitiFile=path.join(dir,'siti-only.json');await saveImportFixture(sitiFile,siti.report);await importReport(page,sitiFile);
  assert.equal(await page.locator('#si canvas').count(),1);
  const exported=await download(page,'#inspect-export',path.join(dir,'siti-only-roundtrip.json'));
  assert.deepEqual(exported.results[0].report,siti.report);
  await page.locator('#complexity').uncheck();assert.equal(await page.locator('#siti-settings').isVisible(),false);
  await page.screenshot({path:path.join(dir,'analysis-targets.png'),fullPage:true});
});

scenario('[analysis-targets] invalid file preview is inline and can be retried or replaced',async({page,app})=>{
  await page.locator('#file').fill(path.join(root,'does-not-exist.mp4'));
  await page.locator('#inspect').waitFor({state:'visible'});
  assert.equal(await page.locator('#enqueue-analyze').isDisabled(),true);
  assert.equal(await page.locator('#stream').isDisabled(),true);
  const retry=page.waitForResponse(r=>r.url().endsWith('/api/probe'));
  await page.locator('#inspect').click();await retry;
  await preview(page,media.source);
  assert.equal(await page.locator('#inspect').isVisible(),false);
  assert.equal(await page.locator('#enqueue-analyze').isEnabled(),true);
  assert.equal((await app.request('status')).jobs.length,0);
});

scenario('[analysis-targets] switching files cancels a pending preview without restoring stale track information',async({page})=>{
  let unblock,started;
  const released=new Promise(resolve=>unblock=resolve),pending=new Promise(resolve=>started=resolve);
  await page.route('**/api/probe',async route=>{
    if(route.request().postDataJSON().file===media.source){started();await released;}
    await route.continue().catch(()=>{});
  });
  try{
    await page.locator('#file').fill(media.source);await pending;
    await preview(page,media.candidate);
    unblock();await page.unrouteAll({behavior:'wait'});
    assert.equal(await page.locator('#file').inputValue(),media.candidate);
    assert.equal(await page.locator('#enqueue-analyze').isEnabled(),true);
    assert.equal(await page.locator('#file-status.error').count(),0);
    assert.match(await page.locator('#inspect-details').innerText(),/候选\.mp4/);
  }finally{unblock()}
});

scenario('[bitrate-window] [units] calculation selection and display aggregation survive report import',async({page,app,dir})=>{
  await page.locator('#complexity').uncheck();
  await preview(page);
  await page.locator('#bitrate-enabled').check();
  await page.locator('#bitrate-window').selectOption('100');
  const {report}=await runTask(page,app,'#enqueue-analyze');
  assert.equal(report.packets.bitrateCurve.windowMs,100);
  assert.equal(report.packets.bitrateCurve.status,'ok');
  assert.equal(await page.locator('#bitrate-optional').evaluate(el=>el.open),true);

  assert.equal(await page.locator('#bitrate-display').inputValue(),'100');
  assert.equal(await page.locator('[id^="audio-"][id$="-display"]').count(),2);
  const videoWidth=await page.locator('#bitrate-display').evaluate(el=>el.getBoundingClientRect().width);
  assert.ok(videoWidth<=120,'short window values use a compact control');
  const audioCanvas=await page.locator('#audio-1 canvas').elementHandle();
  await page.locator('#bitrate-display').selectOption('1000');
  assert.equal(await page.locator('#audio-1-display').inputValue(),'100');
  assert.equal(await audioCanvas.evaluate(el=>el.isConnected),true,'video selection must not redraw audio');
  const videoCanvas=await page.locator('#bitrate canvas').elementHandle();
  await page.locator('#audio-1-display').selectOption('1000');
  assert.equal(await page.locator('#audio-2-display').inputValue(),'100');
  assert.equal(await videoCanvas.evaluate(el=>el.isConnected),true,'audio selection must not redraw video');
  const rateUnit=quantityScale(bitrateView(report.packets.bitrateCurve,1000).map(b=>b.mbps*1e6),'bit/s').unit;
  const view=bitrateView(report.packets.bitrateCurve,1000);
  assert.equal(Number(await page.locator('#bitrate [data-field="to"]').inputValue()),Number(view.at(-1).end.toFixed(6)),'full view includes the final measured interval');
  await page.locator('#bitrate canvas').scrollIntoViewIfNeeded();
  const canvasBox=await page.locator('#bitrate canvas').boundingBox();
  await page.mouse.move(canvasBox.x+76+(canvasBox.width-101)*0.25,canvasBox.y+40);
  assert.match(await page.locator('#bitrate .chart-label dt').first().textContent(),/测量区间（s）/);
  assert.match(await page.locator('#bitrate .chart-label dd').first().textContent(),/^\[[^\]]+, [^\]]+\)$/,'tooltip reports exact interval boundaries');
  assert.equal(await page.locator('#bitrate .chart-field').filter({hasText:'包负载（B）'}).count(),1,'tooltip retains the byte evidence');
  assert.equal(await page.locator('#bitrate .plot-axis-y').textContent(),'纵轴：'+rateUnit);
  await page.locator('#bitrate [data-op="in"]').click();
  assert.equal(await page.locator('#bitrate .plot-axis-y').textContent(),'纵轴：'+rateUnit,'zoom does not change units');
  await page.locator('#bitrate-display').selectOption('100');
  const file=path.join(dir,'bitrate.json');await saveImportFixture(file,report);
  await importReport(page,file);
  assert.equal(await page.locator('#bitrate-optional').evaluate(el=>el.open),true);

  assert.equal(await page.locator('#bitrate-display').inputValue(),'100');
  await page.locator('#bitrate-window').selectOption('1000');
  const next=await runTask(page,app,'#enqueue-analyze');
  assert.equal(next.report.packets.bitrateCurve.windowMs,1000);
  assert.equal(await page.locator('#bitrate-display option').count(),1);
});

scenario('[queue-removal] GUI removes waiting tasks and completed/imported results and clears each scope',async({page,app,dir})=>{
  await page.locator('#file').fill(media.source);
  for(let i=0;i<3;i++){
    const response=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');
    await page.locator('#enqueue-analyze').click();await response;
    await page.waitForFunction(n=>document.querySelectorAll('#queue-list .queue-item').length===n,i+1);
  }
  await page.locator('#queue-list [data-action="remove"]').first().click();
  await page.waitForFunction(()=>document.querySelectorAll('#queue-list .queue-item').length===2);
  assert.equal((await app.request('plans')).plans.length,2);
  assert.equal(await page.locator('#queue-history-list .queue-item').count(),0);
  await page.locator('#queue-clear').click();
  await page.waitForFunction(()=>document.querySelectorAll('#queue-list .queue-item').length===0);
  assert.equal((await app.request('status')).jobs.length,0);
  const active=await app.request('jobs','POST',{type:'trial',file:media.source,stream:0,start:0,duration:1,encoder:'libx265',presets:['slow'],crfs:[18,22,26,30],metrics:['psnr']});
  await page.locator('#cancel').waitFor({state:'visible'});await page.locator('#cancel').click();
  await page.waitForFunction(()=>document.querySelector('#task-label').textContent==='任务已取消');
  assert.ok(!(await app.request('status')).jobs.some(j=>j.id===active.id));
  assert.equal(await page.locator('#queue-history-list .queue-item').count(),0);
  const completed=await app.request('jobs','POST',{type:'inspect',file:media.source});await waitForJob(app.request,completed.id);
  await page.locator(`[data-result-remove="${completed.id}"]`).waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.locator('#queue-history').evaluate(el=>el.open=true);
  for(const selector of ['#queue-panel','#portable-panel',`[data-result-remove="${completed.id}"]`,`[data-job="${completed.id}"][data-action="remove"]`]) {
    const bounds=await page.locator(selector).boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=390,selector+' must fit a narrow viewport');
  }
  await page.setViewportSize({width:1440,height:900});
  await page.locator(`[data-result-remove="${completed.id}"]`).click();
  await page.waitForFunction(()=>document.querySelectorAll('#result-list .queue-item').length===0);
  await assert.rejects(app.request('jobs/'+completed.id+'/report'),/404/);
  const inspected=await preview(page);
  const file=path.join(dir,'import-removal.json');await saveImportFixture(file,inspected);
  await importReport(page,file);
  await page.locator('#result-list [data-result-remove]').waitFor();await page.locator('#result-list [data-result-remove]').click();
  assert.equal(await page.locator('#result-list .queue-item').count(),0);
  assert.equal(await page.locator('#inspect-result').isVisible(),false,'removing the displayed imported result releases its report view');
  await importReport(page,file);
  const done=await app.request('jobs','POST',{type:'inspect',file:media.source});await waitForJob(app.request,done.id);
  await page.locator(`[data-result-remove="${done.id}"]`).waitFor();
  await page.locator('#result-clear').click();
  await page.waitForFunction(()=>document.querySelectorAll('#result-list .queue-item').length===0);
  const failed=await app.request('jobs','POST',{type:'inspect',file:path.join(dir,'missing.mp4')});await waitForJob(app.request,failed.id);
  await page.locator('#queue-history').evaluate(el=>el.open=true);
  await page.locator(`[data-job="${failed.id}"][data-action="remove"]`).waitFor();
  await page.locator('#queue-history-clear').click();
  await page.waitForFunction(()=>document.querySelectorAll('#queue-history-list .queue-item').length===0);
  assert.deepEqual((await app.request('status')).jobs,[]);
});

scenario('[startup] [units] actual browser loads the complete app and the API rejects an absent session token',async({page,app})=>{
  assert.equal((await fetch(app.base+'/api/status')).status,403);
  assert.equal(await page.locator('#enqueue-analyze').isEnabled(),false);
  const help=(await page.locator('p.hint').allTextContents()).join(' ');
  assert.match(help,/最大 256 MB/);assert.match(help,/结果仅在本次运行中保留/);
  assert.doesNotMatch(help,/近期任务自动保留|合计不超过 100 MB/);
  assert.ok(!help.includes('B 表示字节')&&!help.includes('1000 进位'));
  assert.ok(!help.includes('268.435')&&!help.includes('104.858'));
  for(const mode of ['inspect','compare','trial']){
    await page.locator(`[data-mode="${mode}"]`).click();
    assert.equal(await page.locator('#'+mode+'-panel').isVisible(),true);
  }
});
scenario('[basic-properties] actual preview omits automatic sampling and preserves old sample evidence on import',async({page,dir})=>{
  const report=await preview(page),details=page.locator('#inspect-details');
  assert.equal(await details.locator(':scope > .section').count(),1,'preview uses one basic information block');
  assert.equal(await page.locator('#inspect-summary .card').count(),0,'container summary is not repeated');
  assert.equal(await details.locator('.basic-info-extra').getAttribute('open'),null);
  assert.equal(await details.locator('.basic-info-evidence').getAttribute('open'),null);
  assert.equal(await details.locator('[data-track-main] [data-property="component-depth"] dd').innerText(),'8 bit');
  await details.locator('.basic-info-extra > summary').click();
  assert.match(await details.innerText(),/基础帧率（可能为估计）/);
  assert.match(await details.innerText(),/报告帧数/);
  assert.match(await details.innerText(),/报告编码样本位数/);
  await details.locator('.basic-info-evidence > summary').click();
  assert.equal(await details.getByRole('heading',{name:'开头样本核对',exact:true}).count(),0);
  assert.equal(report.frameSampleRead.status,'not-requested');assert.equal(report.frameSample,null);
  assert.ok(report.commands.every(c=>!c.args.includes('-show_frames')&&!c.args.includes('-read_intervals')));
  const rateRow=details.locator('[data-track-extra] [data-property="r_frame_rate"]');
  assert.equal(await rateRow.locator('dd').innerText(),propertyValue(report.raw.streams[0].r_frame_rate,'rate').text+' 帧/s');
  const audio=report.raw.streams.find(s=>s.codec_type==='audio');
  await details.locator('[data-basic-track]').selectOption(String(audio.index));
  assert.equal(await details.locator('[data-track-main] [data-property="sample_rate"] dd').innerText(),audio.sample_rate+' Hz');
  assert.equal(await page.locator('#stream').inputValue(),'0','viewing audio properties must not change the analysis target');
  assert.equal(await details.locator('.basic-info-extra').getAttribute('open'),'','track switching preserves the expanded details');
  assert.equal(await details.locator('[data-track-main] [data-property="component-depth"]').count(),0);
  const file=path.join(dir,'properties-new.json'),saved=await download(page,'#inspect-export',file);
  assert.deepEqual(saved.results[0].report,report);
  await importReport(page,file);
  const restored=await download(page,'#inspect-export',path.join(dir,'properties-restored.json'));
  assert.deepEqual(restored.results[0].report,report);
  const timeoutCommands=[],timed=await probe(report.file,{probeSupplementTimeoutMs:1,commands:timeoutCommands});
  const failed={...report,...timed,commands:timeoutCommands,metadata:metadataSummary(timed)},failedFile=path.join(dir,'properties-failed.json');
  await saveImportFixture(failedFile,failed);await importReport(page,failedFile);
  await page.waitForFunction(()=>document.querySelector('#inspect-details').textContent.includes('读取失败'));
  assert.equal(await details.locator('.notice').filter({hasText:'读取失败'}).count(),1,'pixel descriptor failure stays visible outside folded evidence');
  await details.locator('.basic-info-evidence > summary').click();
  assert.match(await details.innerText(),/读取超时/);assert.doesNotMatch(await details.innerText(),/0 个实际样本/);
  await page.screenshot({path:path.join(dir,'properties-failed.png'),fullPage:true});
  const failedSaved=await download(page,'#inspect-export',path.join(dir,'properties-failed-restored.json'));
  assert.deepEqual(failedSaved.results[0].report,failed);
  const legacyCommands=[],sample=await legacyFrameSample(report.file,report.raw.streams,{commands:legacyCommands});
  const legacy={...report,...sample,commands:[...report.commands,...legacyCommands]};legacy.metadata=metadataSummary(legacy);
  const legacyFile=path.join(dir,'properties-with-samples.json');await saveImportFixture(legacyFile,legacy);
  await importReport(page,legacyFile);
  await page.waitForFunction(()=>document.querySelector('#inspect-details').textContent.includes('个实际样本'));
  await details.locator('.basic-info-evidence > summary').click();
  assert.match(await details.innerText(),new RegExp(`${sample.frameSampleRead.tracks[0].count} 个实际样本`));
  assert.deepEqual((await download(page,'#inspect-export',path.join(dir,'legacy-samples-restored.json'))).results[0].report,legacy);
  const old=structuredClone(report);old.schema='MediaScope/0.1';delete old.pixelFormats;delete old.frameSampleRead;delete old.frameSample;delete old.frameSampleScope;
  const oldFile=path.join(dir,'properties-old.json');await writeFile(oldFile,JSON.stringify(old));await importReport(page,oldFile);
  // An unsupported early wrapper is rejected; the last valid report remains visible.
  const oldSaved=await download(page,'#inspect-export',path.join(dir,'properties-old-restored.json'));
  assert.deepEqual(oldSaved.results[0].report,legacy);
});

scenario('[basic-properties] real subtitles attachments chapters and narrow layout remain accessible without losing export data',async({page,dir})=>{
  const subtitle=path.join(dir,'caption.srt'),attachment=path.join(dir,'notes.txt'),chapters=path.join(dir,'chapters.txt'),file=path.join(dir,'all-tracks.mkv');
  await writeFile(subtitle,'1\n00:00:00,000 --> 00:00:01,000\n真实字幕样本\n');
  await writeFile(attachment,'真实附件样本');
  await writeFile(chapters,';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=第一章\n');
  const commands=[];
  await run(FF,['-v','error','-y','-i',media.source,'-f','srt','-i',subtitle,'-f','ffmetadata','-i',chapters,'-map','0','-map','1','-map_metadata','2','-map_chapters','2','-c','copy','-attach',attachment,'-metadata:s:t','mimetype=text/plain','-metadata:s:t','filename=notes.txt','-metadata:s:s:0','language=zho',file],{commands});
  const report=await preview(page,file),details=page.locator('#inspect-details');
  await writeFile(path.join(dir,'fixture-recipe.json'),JSON.stringify({commands,report}));
  const picker=details.locator('[data-basic-track]');
  assert.equal(await picker.locator('option').count(),report.raw.streams.length);
  for(const type of ['audio','subtitle','attachment']){
    const stream=report.raw.streams.find(s=>s.codec_type===type);assert.ok(stream);
    await picker.selectOption(String(stream.index));
    assert.match(await details.locator('[data-track-main]').innerText(),new RegExp(stream.codec_name));
  }
  assert.match(await details.locator('[data-track-main]').innerText(),/notes\.txt/);
  await details.locator('.basic-info-extra > summary').click();
  await details.getByText('章节 · 1 项',{exact:true}).click();
  assert.match(await details.innerText(),/第一章/);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await details.locator('[data-basic-info]').evaluate(root=>root.scrollWidth>root.clientWidth),false);
  await page.screenshot({path:path.join(dir,'properties-layout-mobile.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:900});
  await picker.selectOption('0');
  await page.screenshot({path:path.join(dir,'properties-layout-desktop.png'),fullPage:true});
  const exported=await download(page,'#inspect-export',path.join(dir,'all-tracks-export.json'));
  assert.deepEqual(exported.results[0].report,report);
});

scenario('[analysis] SI/TI reference settings and HLG display survive GUI plans and reports',async({page,app,dir})=>{
  const vectors=JSON.parse(await readFixture('vqeg-060.json'));
  for(const name of ['rgb24-sdr-pc','gray-sdr-tv','gray16le-srgb-pc','gray12le-hlg-pc','gray10le-hlg-tv-display']){
    const c=vectors.cases.find(c=>c.name===name),fixture=await sitiInputFixture(dir,c);
    await preview(page,fixture.file);await page.locator('#complexity').check();
    if(!await page.locator('#siti-range').isVisible())await page.locator('#siti-input-settings > summary').click();
    assert.equal(await page.locator('#siti-scale').count(),0);assert.equal(await page.locator('#siti-float-depth').count(),0);assert.equal(await page.locator('#siti-alpha').count(),0);
    await page.locator('#siti-range').selectOption(c.range);await page.locator('#siti-transfer').selectOption(c.domain);await page.locator('#siti-matrix').selectOption(c.matrix??'auto');
    if(c.domain==='hlg'){if(name==='gray12le-hlg-pc')assert.equal(await page.locator('#siti-hlg-white').inputValue(),'1000');await page.locator('#siti-hlg-white').fill('2000');if(c.settings.hlg)await page.locator('#siti-hlg-black').fill(String(c.settings.hlg.blackCdM2))}
    await page.locator('#siti-scenes').selectOption('single');
    const {report}=await runTask(page,app,'#enqueue-analyze');assert.equal(report.content.available,true,report.content.reason);
    assert.equal(report.content.execution.configuration.configurationVersion,8);assert.equal(report.content.execution.configuration.outputMultiplier,255);
    if(c.domain==='hlg')assert.equal(report.content.execution.configuration.display.whiteCdM2,2000);
    await page.locator('#inspect-details').getByRole('heading',{name:'SI/TI 内容复杂度',exact:true}).waitFor();
    assert.match(await page.locator('#inspect-details').innerText(),/siti-tools 0\.6\.0 · PQ 域 · 固定尺度 255/);
    const file=path.join(dir,name+'.json'),exported=await download(page,'#inspect-export',file);assert.deepEqual(exported.results[0].report,report);
    await importReport(page,file);assert.match(await page.locator('#inspect-details').innerText(),/固定尺度 255/);
    const response=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');await page.locator('#enqueue-analyze').click();const submitted=(await response).request().postDataJSON();
    const plans=await app.request('plans');assert.deepEqual(plans.plans.at(-1).input.sitiSettings,submitted.sitiSettings);
    await page.screenshot({path:path.join(dir,name+'.png'),fullPage:true});
    for(const snapshot of vectors.historical.filter(h=>h.case===name)){
      const legacy=structuredClone(exported),old=legacy.results[0].report,e=old.content.execution,source=e.configuration.input.source;
      e.configuration=structuredClone(snapshot.configuration);e.configuration.input.source=source;e.method=e.configuration.profile;
      old.content.points=old.content.points.map((p,i)=>({...p,...snapshot.expected[i]}));Object.assign(old.content,sitiSceneSummary(old.content.points,[0]));old.content.notes=['历史 HLG 参考公式；保留原值。'];
      const oldFile=path.join(dir,`historical-${snapshot.id}.json`);await saveImportFixture(oldFile,legacy);await importReport(page,oldFile);assert.match(await page.locator('#inspect-details').innerText(),/历史计算口径，保留原值/);
      const roundTrip=await download(page,'#inspect-export',path.join(dir,`historical-${snapshot.id}-roundtrip.json`));assert.deepEqual(roundTrip.results.at(-1).report,old);
    }
  }
});

scenario('[analysis] GPU SI/TI selection preserves the P.910 SDR method and displays the actual device',async({page,app})=>{
  await preview(page,media.sitiSource);await page.locator('#complexity').check();
  const checked=page.waitForResponse(r=>r.url().endsWith('/api/siti-gpu'));
  await page.locator('#siti-device').selectOption('gpu');const capability=await(await checked).json();
  await page.waitForFunction(()=>!document.querySelector('#siti-device-status').textContent.includes('正在检查'));
  assert.equal(await page.locator('#siti-device').inputValue(),capability.available?'gpu':'cpu');
  assert.equal(await page.locator('#siti-workers').isDisabled(),capability.available);
  const {report}=await runTask(page,app,'#enqueue-analyze');
  assert.equal(report.content.execution.device,capability.available?'gpu':'cpu');
  assert.equal(report.content.execution.method,SITI_COMPAT_PROFILE);
  if(capability.available)assert.equal(report.content.execution.validation.selfTest,'passed');
  assert.equal(report.content.points.length,report.frames.length);
  const method=page.locator('#inspect-details > .section').filter({has:page.locator('h3',{hasText:'SI/TI 内容复杂度'})}).locator('.analysis-explanation');
  assert.equal(await method.evaluate(el=>el.open),false);
  await method.locator(':scope > summary').click();
  assert.match(await method.innerText(),capability.available?/GPU ·/:/CPU ·/);
  assert.match(await page.locator('#inspect-details').innerText(),/siti-tools 0\.6\.0/);
});

scenario('[analysis] a temporary GPU capability failure can be rechecked without disabling GPU selection',async({page})=>{
  await preview(page,media.sitiSource);await page.locator('#complexity').check();
  await page.route('**/api/siti-gpu',route=>route.fulfill({json:{available:false,reason:'临时设备检查失败'}}),{times:1});
  await page.locator('#siti-device').selectOption('gpu');await page.waitForFunction(()=>document.querySelector('#siti-device-status').textContent.includes('临时设备检查失败'));
  assert.equal(await page.locator('#siti-device').inputValue(),'cpu');assert.equal(await page.locator('#siti-device option[value="gpu"]').isDisabled(),false);
  await page.route('**/api/siti-gpu',route=>route.fulfill({json:{available:true,device:'界面重试测试设备'}}),{times:1});
  await page.locator('#siti-gpu-recheck').click();await page.waitForFunction(()=>document.querySelector('#siti-device-status').textContent.includes('界面重试测试设备'));
  await page.locator('#siti-device').selectOption('gpu');assert.equal(await page.locator('#siti-device').inputValue(),'gpu');assert.equal(await page.locator('#siti-workers').isDisabled(),true);
});

scenario('[analysis] SI/TI confirmed scenes exclude boundary TI and export separate scene statistics',async({page,app,dir})=>{
  await preview(page,media.sitiSource);await page.locator('#complexity').check();
  assert.equal(await page.locator('#siti-scenes').inputValue(),'unconfirmed');
  if(!await page.locator('#siti-input-settings').evaluate(el=>el.open))await page.locator('#siti-input-settings > summary').click();
  await page.locator('#siti-scenes').selectOption('confirmed');await page.locator('#siti-scene-frames').fill('1, 7, 12');
  const {report}=await runTask(page,app,'#enqueue-analyze');
  assert.deepEqual(report.content.sceneAnalysis.starts,[0,6,11]);assert.equal(report.content.si,null);assert.equal(report.content.ti,null);
  assert.deepEqual(report.content.points.filter(p=>p.ti===null).map(p=>p.frame),[0,6,11]);assert.equal(report.content.scenes.at(-1).ti,null);
  const details=page.locator('#inspect-details');
  const method=details.locator(':scope > .section').filter({has:page.locator('h3',{hasText:'SI/TI 内容复杂度'})}).locator('.analysis-explanation');
  assert.equal(await method.evaluate(el=>el.open),false);await method.locator(':scope > summary').click();
  assert.match(await method.innerText(),/按用户确认/);assert.match(await details.innerText(),/1–6/);assert.match(await details.innerText(),/7–11/);
  assert.equal(await details.locator('#si canvas').count(),1);assert.equal(await details.locator('#ti canvas').count(),1);
  const exported=await download(page,'#inspect-export',path.join(dir,'scene-export.json'));assert.deepEqual(exported.results[0].report,report);
  await importReport(page,path.join(dir,'scene-export.json'));assert.match(await details.innerText(),/12–12/);
  await page.screenshot({path:path.join(dir,'siti-scenes.png'),fullPage:true});
});

scenario('[analysis] [units] actual multi-audio file, frame scan, GOP, SI/TI and export match the server report',async({page,app,dir})=>{
  const info=await preview(page,media.sitiSource);assert.deepEqual(info.raw,(await probe(media.sitiSource)).raw);
  assert.equal(info.raw.streams.length,3);
  await page.locator('#bitrate-enabled').check();await page.locator('#complexity').check();await page.locator('#siti-device').selectOption('cpu');await page.locator('#siti-workers').selectOption('8');
  assert.equal(await page.locator('#siti-device').inputValue(),'cpu');
  const {report}=await runTask(page,app,'#enqueue-analyze');
  assert.deepEqual(await page.locator('#inspect-details > .section > .report-section-body > summary > h3').allTextContents(),['文件基本信息','重复帧与时间诊断','帧结构与 GOP','SI/TI 内容复杂度','音轨包大小时间分布','音视频码率统计','体积构成']);
  assert.equal(await page.locator('#inspect-details .report-metrics > div').count(),4);
  const cardFonts=await page.locator('#inspect-details .report-metrics dd').evaluateAll(values=>values.map(value=>{
    const style=getComputedStyle(value.querySelector('span')??value);
    return [style.fontFamily,style.fontSize,style.fontWeight,style.color];
  }));
  assert.ok(cardFonts.every(font=>JSON.stringify(font)===JSON.stringify(cardFonts[0])),'unit-bearing values use the same font and color as the other summary values');
  await page.locator('#inspect-details .report-metrics').screenshot({path:path.join(dir,'summary-uniform-font.png')});
  assert.equal(report.frames.length,12);assert.equal(report.tracks.filter(s=>s.type==='audio').length,2);
  assert.equal(report.content.points.length,report.frames.length);
  assert.equal(report.content.execution.requestedWorkers,8);
  assert.equal(report.content.execution.device,'cpu');
  assert.equal(report.content.points[0].ti,null);assert.equal(report.content.ti.count,report.frames.length-1);
  assert.ok(report.commands.length>0&&report.commands.every(c=>c.exitCode===0));
  assert.ok(await page.locator('#frame-plot canvas').isVisible());
  const fileSize=page.locator('[data-property="size"] dd');
  assert.equal(await fileSize.textContent(),formatBytes(report.size));
  assert.equal(await fileSize.getAttribute('title'),byteEvidence(report.size));
  const frameUnit=quantityScale(report.frames.map(f=>f.bytes)).unit;
  assert.equal(await page.locator('#frame-plot .plot-axis-y').textContent(),`纵轴：关联包大小（${frameUnit}）`);
  const switchFrameCoordinates=async value=>{
    const picker=page.locator('#frame-axis');
    await picker.focus();
    // A viewport resize updates layout before ResizeObserver redraws the bitmap.
    // Capture the baseline only after that redraw; keep the switch assertion exact.
    await page.waitForFunction(()=>{
      const canvas=document.querySelector('#frame-plot canvas'),dpr=devicePixelRatio||1;
      return canvas.width===Math.max(1,Math.floor(canvas.clientWidth*dpr))&&
        canvas.height===Math.floor(canvas.clientHeight*dpr);
    });
    const geometry=()=>page.locator('#frame-plot').evaluate(host=>{
      const canvas=host.querySelector('canvas'),rect=canvas.getBoundingClientRect(),
        toolbar=host.querySelector('.plot-controls').getBoundingClientRect(),
        coordinate=host.querySelector('#frame-axis').getBoundingClientRect(),
        yControls=host.querySelector('.plot-y-controls').getBoundingClientRect();
      return {width:rect.width,height:rect.height,top:rect.top+scrollY,
        bitmapWidth:canvas.width,bitmapHeight:canvas.height,
        toolbarHeight:toolbar.height,coordinateWidth:coordinate.width,yControlsLeft:yControls.left};
    });
    const before=await geometry(),scroll=await page.evaluate(()=>scrollY),
      mode=await page.locator('#frame-plot [data-field="x-scale"]').inputValue();
    await picker.selectOption(value);
    assert.deepEqual(await geometry(),before,'coordinate changes preserve the canvas and toolbar geometry');
    assert.equal(await page.evaluate(()=>scrollY),scroll,'coordinate changes must not move the page');
    assert.equal(await picker.evaluate(el=>document.activeElement===el),true,'coordinate choice retains keyboard focus');
    assert.equal(await page.locator('#frame-plot [data-field="x-scale"]').inputValue(),mode,'coordinate changes preserve the expanded input mode');
    await page.locator('#frame-plot').screenshot({path:path.join(dir,`frame-coordinate-${value}-${page.viewportSize().width}.png`)});
  };
  assert.equal(await page.locator('#frame-axis').inputValue(),'time');
  assert.equal(await page.locator('#frame-plot .plot-range #frame-axis').count(),1,'coordinate choice belongs to the shared X controls');
  assert.equal(await page.locator('#frame-full').count(),0,'full view uses the shared toolbar action');
  await singleRow(page.locator('#frame-plot .plot-controls > div'),3);
  await page.locator('#frame-plot .plot-controls').screenshot({path:path.join(dir,'frame-axis-controls.png')});
  assert.match(await page.locator('#frame-plot canvas').getAttribute('aria-label'),/呈现时间 s/);
  assert.equal(Number(await page.locator('#frame-plot [data-field="to"]').inputValue()),1);
  assert.ok(!(await page.locator('#inspect-details').innerText()).includes('MiB'));
  assert.equal(await page.locator('#gop-index').inputValue(),'');
  await page.locator('#gop-next').click();assert.equal(await page.locator('#gop-index').inputValue(),'0');
  assert.equal(report.coding.gops.length,2);
  await page.locator('#gop-next').click();assert.equal(await page.locator('#gop-index').inputValue(),'1');
  assert.match(await page.locator('#gop-info').textContent(),/帧 6–11/);
  assert.equal(Number(await page.locator('#frame-plot [data-field="from"]').inputValue()),.5);
  await switchFrameCoordinates('frame');
  const plot=page.locator('#frame-plot'),span=async()=>Number(await plot.locator('[data-field="to"]').inputValue())-Number(await plot.locator('[data-field="from"]').inputValue());
  assert.equal(await span(),6);await plot.locator('[data-op="in"]').click();assert.ok(await span()<6);
  await plot.locator('[data-op="reset"]').click();assert.equal(await span(),12);
  await switchFrameCoordinates('time');
  assert.equal(Number(await plot.locator('[data-field="from"]').inputValue()),0);
  assert.equal(Number(await plot.locator('[data-field="to"]').inputValue()),1,'full view survives a coordinate change after focusing a GOP');
  await switchFrameCoordinates('frame');
  await plot.locator('[data-field="x-scale"]').selectOption('manual');
  await plot.locator('[data-field="from"]').fill('3');await plot.locator('[data-field="to"]').fill('7');
  await plot.locator('[data-op="apply"]').click();assert.equal(await span(),4);
  assert.equal(await plot.locator('[data-field="from"]').isVisible(),true);
  await page.getByText('逐帧列表 / CSV',{exact:true}).click();
  const csvDownload=page.waitForEvent('download');await page.locator('#csv').click();
  const csvFile=path.join(dir,'actual-frames.csv');await(await csvDownload).saveAs(csvFile);
  const csv=(await readFile(csvFile,'utf8')).trim().split('\n');assert.equal(csv.length,report.frames.length+1);
  assert.deepEqual(csv.slice(1),report.frames.map((f,i)=>[i,f.t,f.type,f.special??'',f.key?1:0,f.bytes,f.duration].join(',')));
  const exported=await download(page,'#inspect-export',path.join(dir,'actual-analysis.json'));
  assert.deepEqual(exported.results[0].report,report);
  assert.equal(exported.timing.totalComputeSeconds,report.timing.computeSeconds);
  assert.match(await page.locator('#result-timing-total').innerText(),/累计计算耗时/);
  const resultRow=page.locator('#result-list .queue-item').filter({has:page.locator('[data-result-open]')}).last();
  assert.match(await resultRow.locator('.result-timing').innerText(),/计算耗时：.*秒/);
  await resultRow.locator('.result-timing-stages > summary').click();
  assert.match(await resultRow.innerText(),/完整扫描视频帧/);
  assert.match(await resultRow.innerText(),/测量 SI\/TI 内容复杂度/);
  assert.deepEqual(parsePortable(JSON.stringify(makePortable({...exported,applicationVersion:exported.producer.applicationVersion}))),exported);
  await page.setViewportSize({width:390,height:844});
  // The responsive tab font transition changes the document's header height.
  await page.locator('.header-nav').evaluate(async nav=>{
    await Promise.all(nav.getAnimations({subtree:true}).map(animation=>animation.finished));
  });
  await switchFrameCoordinates('time');
  await switchFrameCoordinates('frame');
  assert.equal(await page.locator('#frame-plot').evaluate(el=>{
    const bounds=el.getBoundingClientRect();
    return [...el.querySelectorAll('.plot-controls button,.plot-controls input,.plot-controls select')]
      .filter(item=>item.getClientRects().length).every(item=>{const r=item.getBoundingClientRect();return r.left>=bounds.left&&r.right<=bounds.right;});
  }),true,'integrated frame axis controls fit narrow screens');
  await page.locator('#frame-plot .plot-controls').screenshot({path:path.join(dir,'frame-axis-controls-mobile.png')});
});

scenario('[comparison] user confirmation gates actual lossless identity and lossy candidate measurement',async({page,app,dir})=>{
  await page.locator('[data-mode="compare"]').click();
  const unavailable=path.join(dir,'unavailable-before-confirmation.mp4');
  await page.locator('#reference').fill(unavailable);await page.locator('#candidate').fill(unavailable);
  const denied=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');
  await page.locator('#compare').click();const rejected=await waitForJob(app.request,(await(await denied).json()).id);
  assert.equal(rejected.status,'error');assert.match(rejected.message,/请确认/);
  assert.equal(rejected.progress?.phaseIndex,undefined,'confirmation is checked before any media-processing phase');
  await assert.rejects(readFile(path.join(dir,'reports',rejected.id,'failure.json')), {code:'ENOENT'});
  await page.locator('#reference').fill(media.source);await page.locator('#candidate').fill(media.source);
  await page.locator('#confirm').check();
  const identical=await runTask(page,app,'#compare');
  assert.equal(identical.report.metrics.psnr.pooled,'Infinity');assert.equal(identical.report.metrics.ssim.pooled,1);
  await page.locator('#candidate').fill(media.candidate);
  const changed=await runTask(page,app,'#compare');
  assert.ok(Number.isFinite(changed.report.metrics.psnr.pooled));assert.ok(changed.report.metrics.ssim.pooled<1);
  assert.equal(changed.report.metrics.psnr.values.length,12);
  for(const metric of ['psnr','ssim']){
    const m=changed.report.metrics[metric],section=page.locator('#compare-details > .section').filter({has:page.getByRole('heading',{name:metric.toUpperCase(),exact:true})});
    assert.equal(await section.locator('tbody tr').first().locator('td').first().innerText(),m.officialSummary.pooled.toLocaleString('zh-CN',{maximumFractionDigits:6}));
    const components=page.locator('#compare-details > .section').filter({has:page.getByRole('heading',{name:metric.toUpperCase()+' 分量',exact:true})});
    assert.deepEqual(await components.locator('tbody td').allTextContents(),Object.values(m.officialSummary.components).map(v=>v.toLocaleString('zh-CN',{maximumFractionDigits:6})));
  }
});

scenario('[alignment] ordinal pairing requires its own explicit confirmation before a real comparison',async({page,app})=>{
  await page.locator('[data-mode="compare"]').click();
  await page.locator('#reference').fill(media.source);await page.locator('#candidate').fill(media.source);
  await page.locator('#confirm').check();await page.locator('#timing-mode').selectOption('ordinal-confirmed');
  assert.ok(await page.locator('#timing-confirm-row').isVisible());
  await page.locator('#compare').click();assert.equal((await app.request('status')).jobs.length,0);
  await page.locator('#timing-confirm').check();
  const {report}=await runTask(page,app,'#compare');
  assert.equal(report.alignment.pairing,'ordinal-confirmed');assert.equal(report.metrics.psnr.pooled,'Infinity');
});

scenario('[comparison] VMAF official model selection survives real computation, report and queued plan round trips',async({page,app,dir})=>{
  await page.locator('[data-mode="compare"]').click();
  await page.locator('#reference').fill(media.source);await page.locator('#candidate').fill(media.candidate);
  await page.locator('#confirm').check();await page.locator('[name="metric"][value="vmaf"]').check();
  await page.locator('#vmaf-model').selectOption('vmaf_v0.6.1neg');
  const {report}=await runTask(page,app,'#compare');
  assert.equal(report.metrics.vmaf.model,'vmaf_v0.6.1neg');
  assert.equal(report.metrics.vmaf.pooled,JSON.parse(report.metrics.vmaf.raw).pooled_metrics.vmaf.mean);
  assert.match(await page.locator('#compare-details').innerText(),/1080p \/ 3H/);
  assert.match(await page.locator('#compare-details').innerText(),/相对比较/);
  const file=path.join(dir,'vmaf-report.json'),exported=await download(page,'#compare-export',file);
  assert.deepEqual(exported.results[0].report,report);await importReport(page,file);
  assert.match(await page.locator('#compare-details').innerText(),/vmaf_v0.6.1neg/);
  await page.locator('#vmaf-model').selectOption('vmaf_4k_v0.6.1');
  const queued=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');
  await page.locator('#enqueue-compare').click();await queued;
  const plans=await app.request('plans');assert.equal(plans.plans[0].input.vmafModel,'vmaf_4k_v0.6.1');
  await app.request('plans/import','POST',{mode:'replace',start:false,plans:plans.plans});
  assert.deepEqual((await app.request('plans')).plans.map(p=>p.input),plans.plans.map(p=>p.input));
  const broken=structuredClone(plans.plans);broken[0].input.vmafModel='vmaf_v0.6.1:enable_transform=true';
  await assert.rejects(()=>app.request('plans/import','POST',{mode:'replace',start:false,plans:broken}),/模型无效/);
  await saveImportFixture(path.join(dir,'report.json'),report);
});

scenario('[comparison] VMAF undeclared signal computes, displays unknown range, and survives report import and native trial controls',async({page,app,dir})=>{
  const source=path.join(dir,'undeclared.nut');
  await run(FF,['-v','error','-f','lavfi','-i','testsrc2=s=96x64:r=4:d=1,format=yuv422p10le,setparams=range=unknown:color_primaries=unknown:color_trc=unknown:colorspace=unknown','-c:v','rawvideo','-pix_fmt','yuv422p10le','-color_range','unknown','-f','nut',source]);
  await page.locator('[data-mode="compare"]').click();
  await page.locator('#reference').fill(source);await page.locator('#candidate').fill(source);
  await page.locator('#confirm').check();await page.locator('[name="metric"][value="vmaf"]').check();
  const {report}=await runTask(page,app,'#compare');
  assert.equal(report.metrics.vmaf.values.length,4);
  assert.match(await page.locator('#compare-details').innerText(),/范围未声明/);
  assert.match(await page.locator('#compare-details').innerText(),/感知适用性未确认/);
  const file=path.join(dir,'unknown-vmaf-report.json');await download(page,'#compare-export',file);await importReport(page,file);
  assert.match(await page.locator('#compare-details').innerText(),/范围未声明/);
  const rgbRaw=Buffer.alloc(96*64*3*2*4),changedRaw=Buffer.alloc(rgbRaw.length);
  for(let frame=0;frame<4;frame++)for(let plane=0;plane<3;plane++)for(let i=0;i<96*64;i++){
    const offset=((frame*3+plane)*96*64+i)*2,value=(i*17+frame*31+plane*73)%1024;
    rgbRaw.writeUInt16LE(value,offset);changedRaw.writeUInt16LE(plane===2?Math.floor(value/2):value,offset);
  }
  const encodeRgb=async(name,data)=>{const raw=path.join(dir,name+'.raw'),file=path.join(dir,name+'.nut');await writeFile(raw,data);await run(FF,['-v','error','-f','rawvideo','-pixel_format','gbrp10le','-video_size','96x64','-framerate','4','-i',raw,'-c:v','rawvideo','-f','nut',file]);return file;};
  const rgb=await encodeRgb('rgb',rgbRaw),rgbCandidate=await encodeRgb('rgb-changed',changedRaw);
  await page.locator('#reference').fill(rgb);await page.locator('#candidate').fill(rgbCandidate);
  const rgbResult=await runTask(page,app,'#compare');
  assert.ok(Number.isFinite(rgbResult.report.metrics.psnr.components.r));assert.equal(rgbResult.report.metrics.psnr.components.g,'Infinity');
  assert.match(await page.locator('#compare-details').innerText(),/R 红\s+G 绿\s+B 蓝/);
  await page.locator('[data-mode="trial"]').click();await page.locator('#trial-file').fill(source);
  await page.locator('#trial-duration').fill('1');await page.locator('#trial-vmaf').check();
  await page.locator('#trial-depth').selectOption('both');
  assert.equal(await page.locator('#trial-vmaf').isEnabled(),true);assert.equal(await page.locator('#trial-vmaf').isChecked(),true);
  await page.locator('#trial-depth').selectOption('native');await page.locator('#trial-encoder').selectOption('libx265');
  await page.locator('[name="trial-preset"][value="medium"]').uncheck();await page.locator('[name="trial-preset"][value="ultrafast"]').check();
  await page.locator('#trial-crfs').fill('18,23,28');await page.locator('#trial-vmaf-model').selectOption('vmaf_4k_v0.6.1');
  const trial=await runTask(page,app,'#trial');assert.equal(trial.report.rows.length,3);
  assert.ok(trial.report.rows.every(row=>row.metrics.vmaf.model==='vmaf_4k_v0.6.1'));
  await saveImportFixture(path.join(dir,'report.json'),trial.report);
});

scenario('[trial] [units] [charts] real x264 trial encodes both CRFs, preserves frame metrics and cleans generated video',async({page,app,dir})=>{
  await page.locator('[data-mode="trial"]').click();await page.locator('#trial-file').fill(media.source);
  await page.locator('#trial-duration').fill('1');await page.locator('#trial-encoder').selectOption('libx264');
  await page.locator('[name="trial-preset"][value="medium"]').uncheck();await page.locator('[name="trial-preset"][value="ultrafast"]').check();
  await page.locator('#trial-crfs').fill('20,38');
  const {report}=await runTask(page,app,'#trial');
  assert.deepEqual(report.rows.map(r=>r.crf),[20,38]);assert.deepEqual(report.experiment.retainedFiles,[]);
  assert.ok(report.rows.every(r=>r.metrics.psnr.values.length===report.experiment.actualFrames));
  assert.ok(report.rows[0].videoBytes>report.rows[1].videoBytes);
  assert.equal(await page.locator('#trial-sample-table tbody tr').first().locator('td').nth(4).innerText(),report.rows[0].metrics.psnr.officialSummary.pooled.toLocaleString('zh-CN',{maximumFractionDigits:6}));
  assert.ok(await page.locator('#trial-frames canvas').isVisible());
  assert.equal(await page.locator('#rd .plot-range #rd-axis').count(),1);
  assert.equal(await page.locator('#rd .plot-y-controls #rd-metric').count(),1);
  assert.equal(await page.locator('#trial-frames .plot-y-controls #trial-frame-metric').count(),1);
  await page.locator('#rd .plot-controls').screenshot({path:path.join(dir,'rd-axis-controls.png')});
  await page.locator('#trial-frames .plot-controls').screenshot({path:path.join(dir,'trial-axis-controls.png')});
  await setYBounds(page,'#trial-frames',40,50);
  await page.locator('[name="plot-crf"][value="38"]').uncheck();
  assert.equal(await page.locator('#trial-frames [data-field="scale"]').inputValue(),'manual');
  assert.equal(await page.locator('#trial-frames [data-field="y-min"]').inputValue(),'40');
  await page.locator('[name="plot-crf"][value="20"]').uncheck();
  assert.equal(await page.locator('#trial-frames .plot-y-controls #trial-frame-metric').isVisible(),true,'empty data keeps the metric selector usable');
  await page.locator('#trial-frame-metric').selectOption('ssim');
  assert.match(await page.locator('#trial-frames').innerText(),/至少选择一个 CRF/);
  await page.locator('#trial-frame-metric').selectOption('psnr');
  await page.locator('[name="plot-crf"][value="38"]').check();
  assert.equal(await page.locator('#trial-frames [data-field="y-max"]').inputValue(),'50','restoring a curve after deselecting all retains locked bounds');
  await page.locator('#trial-frame-metric').selectOption('ssim');
  assert.equal(await page.locator('#trial-frames [data-field="scale"]').inputValue(),'full');
  await page.locator('#trial-frame-metric').selectOption('psnr');
  assert.equal(await page.locator('#trial-frames [data-field="scale"]').inputValue(),'manual');
  assert.equal(await page.locator('#trial-frames [data-field="y-max"]').inputValue(),'50');
  await page.locator('#trial-psnr canvas').hover({position:{x:80,y:50}});
  assert.equal(await page.locator('#trial-psnr .chart-field').filter({hasText:metricLabels.psnr}).locator('dd').textContent(),report.rows[0].metrics.psnr.pooled.toLocaleString('zh-CN',{maximumFractionDigits:6}), 'quality fields retain their complete original precision');
  const unit=quantityScale(report.rows.map(r=>r.videoBytes)).unit;
  await page.locator('#rd-axis').selectOption('videoBytes');
  await page.locator('#rd-metric').selectOption('ssim');
  assert.equal(await page.locator('#rd-axis').inputValue(),'videoBytes','changing Y retains the selected X metric');
  await page.locator('#rd-metric').selectOption('psnr');
  assert.match(await page.locator('#rd canvas').getAttribute('aria-label'),new RegExp(`视频包体积（${unit}）`));
  await page.locator('#rd [data-op="in"]').click();
  assert.match(await page.locator('#rd canvas').getAttribute('aria-label'),new RegExp(`视频包体积（${unit}）`));
  const exported=await download(page,'#trial-export',path.join(dir,'units-trial.json'));
  assert.deepEqual(exported.results[0].report,report);
  await importReport(page,path.join(dir,'units-trial.json'));
  assert.equal(await page.locator('#trial-frames [data-field="scale"]').inputValue(),'full','an imported report starts a new view without borrowing old bounds');
  await page.locator('#rd-axis').selectOption('videoBytes');
  assert.match(await page.locator('#rd canvas').getAttribute('aria-label'),new RegExp(`视频包体积（${unit}）`));
  await page.locator('#trial-crfs').fill('0');
  const lossless=await runTask(page,app,'#trial');
  assert.equal(lossless.report.rows[0].metrics.psnr.pooled,'Infinity');
  await page.locator('#trial-psnr canvas').hover({position:{x:80,y:50}});
  assert.match(await page.locator('#trial-psnr .chart-label').innerText(),/Infinity/,'infinite quality is not presented as a missing measurement');
});

scenario('[bd-rate] changed presets distinguish the displayed single-group report from a completed queued two-group trial',async({page,app,dir})=>{
  await page.locator('[data-mode="trial"]').click();await page.locator('#trial-file').fill(media.source);
  await page.locator('#trial-duration').fill('1');await page.locator('#trial-encoder').selectOption('libx264');
  await page.locator('[name="trial-preset"][value="medium"]').uncheck();await page.locator('[name="trial-preset"][value="ultrafast"]').check();
  await page.locator('#trial-crfs').fill('18,36');
  const initial=await runTask(page,app,'#trial');
  assert.match(await page.locator('#bd-result').innerText(),/当前报告只有一组/);
  assert.match(await page.locator('#bd-report-context').innerText(),/1 条曲线，2 个采样点/);
  assert.equal(await page.locator('#bd-report-context .notice').count(),0);
  await page.locator('[name="trial-preset"][value="superfast"]').check();
  assert.match(await page.locator('#bd-report-context').innerText(),/当前设置与报告不同/);
  assert.equal(await page.locator('#bd-anchor option').count(),1);
  const response=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');
  await page.locator('#enqueue-trial').click();const submitted=await response,job=await submitted.json();
  assert.deepEqual(submitted.request().postDataJSON().presets,['ultrafast','superfast']);
  if(!(await app.request('status')).queueRunning)await page.locator('#queue-start').click();
  const done=await waitForJob(app.request,job.id);assert.equal(done.status,'done',JSON.stringify(done));
  const completed=await app.request(`jobs/${job.id}/report`);
  assert.equal(completed.rows.length,4);assert.deepEqual(completed.experiment.presets,['ultrafast','superfast']);
  assert.equal(await page.locator('#trial-result').getAttribute('data-report-owner'),initial.job.id);
  assert.equal(await page.locator('#bd-anchor option').count(),1,'a queued task must not silently replace the viewed report');
  await page.locator(`[data-result-open="${job.id}"]`).click();
  await page.waitForFunction(id=>document.querySelector('#trial-result').dataset.reportOwner===id,job.id);
  await openComparisonPanels(page);
  assert.equal(await page.locator('#bd-anchor option').count(),2);
  assert.match(await page.locator('#bd-report-context').innerText(),/2 条曲线，4 个采样点/);
  assert.equal(await page.locator('#bd-report-context .notice').count(),0);
  assert.match(await page.locator('#bd-result').innerText(),/至少需要 4 个/);
  await page.locator('#bd-profile').selectOption('exploratory');
  assert.equal(await page.locator('#bd-result tbody tr').count(),1);
  await writeFile(path.join(dir,'report.json'),JSON.stringify({initial:initial.report,completed}));
  await page.locator('#bd-result').locator('..').screenshot({path:path.join(dir,'bd-report-context.png')});
});

scenario('[bd-rate] real trial curves calculate all three metrics, reverse baseline and survive report export/import',async({page,app,dir})=>{
  await page.locator('[data-mode="trial"]').click();await page.locator('#trial-file').fill(media.source);
  await page.locator('#trial-duration').fill('1');await page.locator('#trial-encoder').selectOption('libx264');
  await page.locator('[name="trial-preset"][value="medium"]').uncheck();
  for(const preset of ['ultrafast','fast'])await page.locator(`[name="trial-preset"][value="${preset}"]`).check();
  await page.locator('#trial-crfs').fill('18,24,30,36');await page.locator('#trial-vmaf').check();
  let {report}=await runTask(page,app,'#trial');
  await writeFile(path.join(dir,'report.json'),JSON.stringify(report));
  const groups=[...new Set(report.rows.map(rowLabel))];assert.equal(groups.length,2);
  const check=async(metric,a=0,b=1)=>{
    await page.locator('#bd-profile').selectOption('exploratory');
    await page.locator('#bd-anchor').selectOption(String(a));await page.locator('#bd-test').selectOption(String(b));
    await page.locator('#bd-metric').selectOption(metric);
    const result=trialBdRate(report.rows,groups[a],groups[b],metric,'exploratory');
    assert.equal(result.ok,true,JSON.stringify(result));
    const cells=page.locator('#bd-result tbody td');
    assert.equal(await cells.first().innerText(),`${result.percent>0?'+':''}${result.percent.toLocaleString('zh-CN',{maximumFractionDigits:3})} %`);
    assert.match(await cells.nth(1).innerText(),metric==='ssim'?/SSIM dB/:metric==='psnr'?/PSNR/:/VMAF/);
    assert.equal(await cells.nth(3).innerText(),result.pointCounts.join(' / '));return result;
  };
  const forward=await check('psnr'),reverse=await check('psnr',1,0);
  assert.ok(Math.abs((1+forward.percent/100)*(1+reverse.percent/100)-1)<1e-10);
  await check('ssim');await check('vmaf');
  await page.locator('#bd-test').selectOption('0');assert.match(await page.locator('#bd-result').innerText(),/两个不同/);
  const file=path.join(dir,'bd-trial.json'),exported=await download(page,'#trial-export',file);
  assert.deepEqual(exported.results[0].report,report);
  await importReport(page,file);await check('psnr');await check('ssim');await check('vmaf');
  await page.locator('#bd-result').locator('..').screenshot({path:path.join(dir,'bd-rate.png')});
  assert.doesNotMatch(await page.locator('#bd-result').innerText(),/采样稀疏/);
  for(const crfs of ['18,36','18,27,36']){
    await page.locator('#trial-crfs').fill(crfs);report=(await runTask(page,app,'#trial')).report;
    const count=crfs.split(',').length, sparseDir=path.join(dir,`sparse-${count}`);
    await mkdir(sparseDir);await writeFile(path.join(sparseDir,'report.json'),JSON.stringify(report));
    for(const metric of ['psnr','ssim','vmaf']){
      await check(metric);assert.match(await page.locator('#bd-result').innerText(),/采样稀疏/);
    }
    const sparseFile=path.join(sparseDir,'export.json');await download(page,'#trial-export',sparseFile);
    await importReport(page,sparseFile);await check('psnr');
    assert.match(await page.locator('#bd-result').innerText(),/采样稀疏/);
    await page.locator('#bd-result').locator('..').screenshot({path:path.join(sparseDir,'bd-rate.png')});
  }
  await page.locator('#trial-crfs').fill('24');
  await runTask(page,app,'#trial');assert.match(await page.locator('#bd-result').innerText(),/至少需要 4 个/);
  await page.locator('#bd-profile').selectOption('exploratory');assert.match(await page.locator('#bd-result').innerText(),/至少需要 2 个/);
});

scenario('[bd-rate] reference mode uses measured Y and elementary bitrate, exports a recomputable comparison and refuses sparse input',async({page,app,dir})=>{
  await page.locator('[data-mode="trial"]').click();await page.locator('#trial-file').fill(media.source);
  await page.locator('#trial-duration').fill('1');await page.locator('#trial-encoder').selectOption('libx264');
  await page.locator('[name="trial-preset"][value="medium"]').uncheck();
  for(const preset of ['ultrafast','fast'])await page.locator('[name="trial-preset"][value="'+preset+'"]').check();
  await page.locator('#trial-crfs').fill('18,24,30,36');
  const {report}=await runTask(page,app,'#trial');
  const groups=[...new Set(report.rows.map(rowLabel))],expected=trialBdRate(report.rows,groups[0],groups[1],'psnr');
  assert.equal(expected.ok,true,JSON.stringify(expected));
  assert.equal(await page.locator('#bd-profile').inputValue(),'reference');
  assert.match(await page.locator('#bd-result').innerText(),/PSNR-Y 帧算术均值/);
  assert.match(await page.locator('#bd-result').innerText(),/基本码流/);
  assert.equal(await page.locator('#bd-plot canvas').count(),1);
  assert.match(await page.locator('#bd-plot-note').innerText(),/PSNR-Y 帧均值/);
  const exported=await download(page,'#bd-export',path.join(dir,'bd-reference.json'));
  // Check lossless export against a recomputation in the producing JS engine.
  // Chromium and Node Math.exp can differ in the last binary digit; the fixed
  // independent numerical references are checked by bd-rate.test.mjs.
  const browserExpected=await page.evaluate(async({rows,groups})=>{
    const {trialBdRate}=await import('/trial-model.js');return trialBdRate(rows,groups[0],groups[1],'psnr');
  },{rows:report.rows,groups});
  const saved=exported.results[0].report.bdRateComparisons[0];assert.deepEqual(saved.result,browserExpected);
  assert.equal(saved.profile,'reference');
  await importReport(page,path.join(dir,'bd-reference.json'));
  assert.equal(await page.locator('#bd-profile').inputValue(),'reference');
  assert.equal(await page.locator('#bd-export').isEnabled(),true);
  await page.locator('#bd-anchor').selectOption('1');await page.locator('#bd-test').selectOption('0');
  const reverse=trialBdRate(report.rows,groups[1],groups[0],'psnr');
  assert.equal(await page.locator('#bd-result tbody td').first().innerText(),(reverse.percent>0?'+':'')+reverse.percent.toLocaleString('zh-CN',{maximumFractionDigits:3})+' %');
  await page.locator('#bd-result').locator('..').screenshot({path:path.join(dir,'bd-reference.png')});
  await page.locator('#trial-crfs').fill('18,27,36');await runTask(page,app,'#trial');
  assert.match(await page.locator('#bd-result').innerText(),/至少需要 4 个/);
  assert.equal(await page.locator('#bd-export').isEnabled(),false);
  await writeFile(path.join(dir,'report.json'),JSON.stringify(report));
});

scenario('[gop-view] custom frame viewports highlight only intersecting GOPs without stale selection or hover records',async({page,app,dir})=>{
  const file=path.join(dir,'four-gops.mp4');
  await run(FF,['-v','error','-y','-f','lavfi','-i','testsrc2=size=64x48:rate=12:duration=4','-c:v','libx264','-g','12','-keyint_min','12','-sc_threshold','0','-bf','2',file]);
  await preview(page,file);const {report}=await runTask(page,app,'#enqueue-analyze');
  assert.equal(report.frames.length,48);assert.equal(report.coding.gops.length,4);
  const strip=page.locator('#gop-overview canvas'),plot=page.locator('#frame-plot'),index=page.locator('#gop-index'),info=page.locator('#gop-info');
  const readout=page.locator('#gop-overview .chart-label');
  const emptyReadout=async()=>{
    assert.deepEqual(await readout.locator('dt').allTextContents(),['GOP','访问类型','显示帧区间','帧数']);
    assert.deepEqual(await readout.locator('dd').allTextContents(),['—','—','—','—']);
  };
  const layout=()=>page.locator('#gop-overview').evaluate(host=>({height:host.getBoundingClientRect().height,nextOffset:host.nextElementSibling.getBoundingClientRect().top-host.getBoundingClientRect().top}));
  // A viewport change completes before ResizeObserver necessarily redraws the
  // bitmap. Sample only once the real drawing buffer matches the CSS size.
  const readyStrip=()=>page.waitForFunction(()=>{
    const canvas=document.querySelector('#gop-overview canvas');
    return canvas?.clientWidth>0 && canvas.clientHeight>0 &&
      canvas.width===Math.floor(canvas.clientWidth*devicePixelRatio) &&
      canvas.height===Math.floor(canvas.clientHeight*devicePixelRatio);
  });
  const edges=async()=>{await readyStrip();return strip.evaluate((canvas,gops)=>{const c=canvas.getContext('2d'),d=canvas.width/canvas.clientWidth;return gops.map(g=>Array.from(c.getImageData(Math.floor((g.start+g.count/2)/48*canvas.width),Math.floor(6*d),1,1).data));},report.coding.gops);};
  const alphas=async()=>{await readyStrip();return strip.evaluate((canvas,gops)=>{const c=canvas.getContext('2d'),d=canvas.width/canvas.clientWidth;return gops.map(g=>c.getImageData(Math.floor((g.start+g.count/2)/48*canvas.width),Math.floor(10*d),1,1).data[3]);},report.coding.gops);};
  const highlighted=async()=>{const opacity=await alphas();return opacity.flatMap((alpha,i)=>alpha===255?[i]:[]);};
  const timeFull=async()=>{
    assert.equal(await index.inputValue(),'');assert.equal(await info.innerText(),'主图：全片');
    await emptyReadout();
    assert.match(await strip.getAttribute('aria-label'),/未定位单个 GOP/);
    assert.equal(Number(await plot.locator('[data-field="from"]').inputValue()),0);
    assert.ok(Math.abs(Number(await plot.locator('[data-field="to"]').inputValue())-4)<.001);
    assert.ok((await alphas()).every(alpha=>alpha===255),'full view shows every GOP without singling one out');
  };
  const focus=async i=>{
    const box=await strip.boundingBox(),g=report.coding.gops[i];
    await strip.click({position:{x:(g.start+g.count/2)/48*box.width,y:16}});
    assert.equal(await index.inputValue(),String(i));assert.match(await strip.getAttribute('aria-label'),new RegExp('当前定位 GOP '+i));
    const opacity=await alphas();assert.equal(opacity[i],255);assert.ok(opacity.some(alpha=>alpha<200));
  };
  await timeFull();
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:900});
    await strip.evaluate(canvas=>canvas.scrollIntoView({block:'center'}));
    const stable=await layout(),baseEdges=await edges(),box=await strip.boundingBox();
    await strip.hover({position:{x:box.width*.375,y:16}});
    assert.deepEqual(await readout.locator('dd').allTextContents(),['1',report.coding.gops[1].label,'12–23','12']);
    const hoverEdges=await edges();
    assert.notDeepEqual(hoverEdges[1],baseEdges[1],'only the hovered GOP receives a temporary outline');
    assert.deepEqual(hoverEdges.filter((_,i)=>i!==1),baseEdges.filter((_,i)=>i!==1));
    assert.deepEqual(await layout(),stable,'hovering must not move the following controls');
    assert.equal(await index.inputValue(),'');assert.equal(await info.innerText(),'主图：全片');
    await page.locator('#gop-overview').screenshot({path:path.join(dir,`gop-hover-${width}.png`)});
    await strip.hover({position:{x:box.width/2,y:16}});
    assert.equal(await readout.locator('dd').first().textContent(),'2','a shared boundary belongs to the following GOP');
    await strip.hover({position:{x:box.width/2,y:50}});
    await emptyReadout();assert.deepEqual(await edges(),baseEdges,'canvas padding has no hover highlight');
    await strip.hover({position:{x:box.width*.9,y:16}});
    await plot.locator('[data-op="reset"]').hover();
    await emptyReadout();assert.deepEqual(await edges(),baseEdges);
    assert.deepEqual(await layout(),stable,'leaving the strip keeps the same readout space, including narrow layouts');
  }
  await page.setViewportSize({width:1440,height:900});
  await timeFull();await setYBounds(page,'#frame-plot',.1,4);
  const y=async()=>Promise.all(['scale','y-min','y-max'].map(field=>plot.locator('[data-field="'+field+'"]').inputValue())),locked=await y();
  await focus(2);assert.match(await info.innerText(),/帧 24–35/);
  const selectedReadout=await readout.locator('dd').allTextContents(),selectedEdges=await edges(),selectedLayout=await layout(),selectedBox=await strip.boundingBox();
  await strip.hover({position:{x:selectedBox.width*.9,y:16}});
  assert.equal(await readout.locator('dd').first().textContent(),'3');
  assert.equal(await index.inputValue(),'2','hovering another GOP does not change the explicit selection');
  await plot.locator('[data-op="reset"]').hover();
  assert.deepEqual(await readout.locator('dd').allTextContents(),selectedReadout,'leaving restores the explicitly selected GOP');
  assert.deepEqual(await edges(),selectedEdges);assert.deepEqual(await layout(),selectedLayout);
  await plot.locator('[data-op="reset"]').click();await timeFull();assert.deepEqual(await y(),locked);
  await focus(1);await plot.locator('canvas').dblclick({position:{x:150,y:70}});await timeFull();
  await focus(3);await plot.locator('[data-field="x-scale"]').selectOption('manual');await plot.locator('[data-field="x-scale"]').selectOption('full');await timeFull();
  await focus(2);await plot.locator('[data-op="in"]').click();
  assert.equal(await index.inputValue(),'');assert.equal(await info.innerText(),'主图：自定义范围');assert.deepEqual(await highlighted(),[2]);
  await plot.locator('[data-op="reset"]').click();await timeFull();
  const plotBox=await plot.locator('canvas').boundingBox();
  await page.mouse.move(plotBox.x+76+(plotBox.width-101)*.275,plotBox.y+70);
  await page.mouse.down();await page.mouse.move(plotBox.x+76+(plotBox.width-101)*.55,plotBox.y+70,{steps:6});await page.mouse.up();
  assert.equal(await index.inputValue(),'');assert.equal(await info.innerText(),'主图：自定义范围');assert.deepEqual(await highlighted(),[1,2]);
  assert.match(await strip.getAttribute('aria-label'),/自定义范围涉及 2 个 GOP/);
  await page.locator('#toggle-island').click();
  await strip.evaluate(canvas=>canvas.scrollIntoView({block:'center'}));
  await strip.screenshot({path:path.join(dir,'gop-custom-view.png')});
  await plot.locator('[data-op="reset"]').click();await timeFull();
  await focus(2);await plot.locator('[data-field="x-scale"]').selectOption('manual');
  await plot.locator('[data-field="from"]').fill('1.1');await plot.locator('[data-field="to"]').fill('2.2');await plot.locator('[data-op="apply"]').click();
  assert.equal(await index.inputValue(),'');assert.equal(await info.innerText(),'主图：自定义范围');assert.deepEqual(await highlighted(),[1,2]);
  const box=await strip.boundingBox();await strip.hover({position:{x:box.width*.9,y:16}});
  assert.match(await page.locator('#gop-overview .chart-label').innerText(),/3/);
  await plot.locator('[data-op="reset"]').hover();await emptyReadout();
  assert.deepEqual(await highlighted(),[1,2],'hovering another GOP does not change the viewport highlights');
  await plot.locator('[data-op="right"]').click();await plot.locator('[data-op="right"]').click();assert.deepEqual(await highlighted(),[2,3]);
  await plot.locator('[data-op="reset"]').click();await timeFull();
  await page.locator('#gop-next').click();assert.equal(await index.inputValue(),'0');assert.equal(await page.locator('#gop-prev').isDisabled(),true);
  await page.locator('#gop-next').click();assert.equal(await index.inputValue(),'1');
  await index.fill('3');await index.press('Tab');await page.locator('#frame-axis').selectOption('frame');
  assert.equal(await index.inputValue(),'3');assert.equal(Number(await plot.locator('[data-field="from"]').inputValue()),36);assert.equal(Number(await plot.locator('[data-field="to"]').inputValue()),48);
  await plot.locator('[data-op="reset"]').click();assert.equal(await index.inputValue(),'');assert.equal(Number(await plot.locator('[data-field="to"]').inputValue()),48);
  await plot.locator('[data-field="from"]').fill('12');await plot.locator('[data-field="to"]').fill('24');await plot.locator('[data-op="apply"]').click();
  assert.deepEqual(await highlighted(),[1],'touching a frame boundary does not include adjacent GOPs');
  await plot.locator('[data-field="from"]').fill('11.5');await plot.locator('[data-field="to"]').fill('24.5');await plot.locator('[data-op="apply"]').click();
  assert.deepEqual(await highlighted(),[0,1,2],'partially intersecting GOPs are highlighted in frame coordinates too');
  await page.locator('#frame-axis').selectOption('time');await timeFull();assert.deepEqual(await y(),locked);
  await index.fill('2');await index.press('Tab');await index.fill('');await index.press('Tab');await timeFull();
  await page.locator('#gop-overview').locator('..').screenshot({path:path.join(dir,'gop-full-view.png')});
  const exported=await download(page,'#inspect-export',path.join(dir,'report.json'));assert.deepEqual(exported.results[0].report,report);
});
scenario('[packet-distribution] actual audio packets, optional rates and frame axes survive export/import with legacy fallback',async({page,app,dir})=>{
  const {report}=await analyze(page,app);
  assert.equal(await page.locator('#frame-plot canvas').count(),1,'video reuses the existing graph');
  const frameReadout=page.locator('#frame-plot .chart-label'),frameCanvas=page.locator('#frame-plot canvas');
  await frameCanvas.hover({position:{x:77,y:40}});
  const frameUnit=quantityScale(report.frames.map(f=>f.bytes)).unit;
  assert.deepEqual(await frameReadout.locator('dt').allTextContents(),['呈现时间（s）','显示帧','预测类型','访问类型',`关联包大小（${frameUnit}）`]);
  assert.equal(await frameReadout.locator('dd').nth(0).textContent(),quantityNumber(report.frames[0].t,6));
  assert.equal(await frameReadout.locator('dd').nth(1).textContent(),'0');
  assert.equal(await frameReadout.locator('dd').nth(4).locator('[title]').getAttribute('title'),byteEvidence(report.frames[0].bytes));
  assert.doesNotMatch(await frameReadout.textContent(),/[·|]/,'real frame evidence has no duplicated axis prefix or loose separators');
  await frameReadout.screenshot({path:path.join(dir,'real-frame-readout.png')});
  await frameCanvas.click({position:{x:77,y:40}});
  const pinnedFrame=await frameReadout.textContent();
  await frameCanvas.hover({position:{x:250,y:40}});
  assert.equal(await frameReadout.textContent(),pinnedFrame,'a real frame readout stays on the explicitly pinned record');
  await page.locator('#frame-plot [data-op="reset"]').hover();
  assert.equal(await page.locator('#frame-plot .plot-hover-line.is-pinned').isVisible(),true);
  await page.locator('#frame-plot [data-op="reset"]').click();
  assert.equal(await frameReadout.textContent(),pinnedFrame,'full view preserves a real pinned frame');
  await page.locator('#frame-plot [data-op="in"]').click();
  assert.equal(await page.locator('#frame-plot .plot-hover-line.is-pinned').count(),1);
  assert.equal(await page.locator('#frame-plot .plot-hover-line').isVisible(),false);
  assert.equal(await frameReadout.textContent(),pinnedFrame,'an excluded real frame retains its evidence');
  await page.locator('#frame-plot [data-op="reset"]').click();
  assert.equal(await page.locator('#frame-plot .plot-hover-line').isVisible(),true);
  await frameCanvas.click({position:{x:250,y:40}});
  const relocatedFrame=Number(await frameReadout.locator('dd').nth(1).textContent());
  assert.ok(relocatedFrame>0&&relocatedFrame<report.frames.length,'clicking a different real frame directly replaces the pin');
  assert.equal(await frameReadout.locator('dd').nth(0).textContent(),quantityNumber(report.frames[relocatedFrame].t,6));
  assert.equal(Number(await page.locator('#frame-detail tbody tr').first().locator('td').first().textContent()),relocatedFrame,'the original frame-details action follows the new pin');
  const frameDetail=await page.locator('#frame-detail').textContent(),fixedLine=await page.locator('#frame-plot .plot-hover-line').boundingBox();
  await page.mouse.click(fixedLine.x+fixedLine.width/2,fixedLine.y+20);
  assert.ok((await frameReadout.locator('dd').allTextContents()).every(value=>value==='—'));
  assert.equal(await page.locator('#frame-detail').textContent(),frameDetail,'canceling the pin preserves the existing selected-frame evidence');
  assert.equal(await page.locator('#bitrate-optional').evaluate(el=>el.open),true);
  assert.equal(await page.locator('#audio-packets-optional').evaluate(el=>el.open),false);
  assert.equal(await page.locator('#audio-packets-optional').getAttribute('class'),'report-section-body');
  assert.equal(await page.locator('#audio-packets-optional > summary').innerText(),'音轨包大小时间分布');
  assert.equal(await page.getByText('展开音轨包大小时间分布',{exact:true}).count(),0,'one disclosure controls the whole audio packet section');
  assert.equal(await page.locator('#audio-packets-1 canvas').isVisible(),false);
  await page.locator('#audio-packets-optional > summary').click();
  for(const track of report.tracks.filter(t=>t.type==='audio')){
    const id=`audio-packets-${track.index}`,d=track.packetDistribution;
    assert.ok(await page.locator(`#${id} canvas`).isVisible());
    assert.equal(await page.locator(`#${id} .plot-axis-y`).textContent(),`纵轴：包大小（${quantityScale(d.packets.map(row=>row[3])).unit}）`);
    assert.equal(d.packets.reduce((n,row)=>n+BigInt(row[3]),0n),BigInt(track.bytes));
    const unit=await page.locator(`#${id} .plot-axis-y`).textContent();
    await page.locator(`#${id} [data-op="in"]`).click();assert.equal(await page.locator(`#${id} .plot-axis-y`).textContent(),unit);
    await page.getByText(`音轨 #${track.index} 逐包列表 / CSV`,{exact:true}).click();
    const pending=page.waitForEvent('download');await page.locator(`#${id}-csv`).click();
    const csvFile=path.join(dir,`audio-${track.index}.csv`);await(await pending).saveAs(csvFile);
    const rows=(await readFile(csvFile,'utf8')).trim().split('\n');assert.equal(rows.length,d.count+1);
    assert.deepEqual(rows.slice(1).map(row=>row.split(',').slice(1,5)),d.packets.map(row=>row.map(v=>v??'')));
  }
  await page.locator('#frame-axis').selectOption('frame');assert.match(await page.locator('#frame-plot canvas').getAttribute('aria-label'),/显示帧/);
  await frameCanvas.hover({position:{x:77,y:40}});
  assert.deepEqual(await frameReadout.locator('dt').allTextContents(),['显示帧','呈现时间（s）','预测类型','访问类型',`关联包大小（${frameUnit}）`]);
  await page.locator('#frame-axis').selectOption('time');
  await page.locator('#gop-next').click();assert.equal(await page.locator('#gop-index').inputValue(),'0');
  await page.locator('#gop-next').click();assert.match(await page.locator('#frame-detail').innerText(),/6/);
  await page.locator('#frame-plot [data-field="x-scale"]').selectOption('manual');
  await page.locator('#frame-plot [data-field="x-scale"]').selectOption('full');
  assert.equal(Number(await page.locator('#frame-plot [data-field="from"]').inputValue()),0);
  await page.locator('#frame-axis').selectOption('frame');
  assert.equal(Number(await page.locator('#frame-plot [data-field="to"]').inputValue()),report.frames.length,'automatic X also clears GOP focus before changing coordinate types');
  const file=path.join(dir,'packets-export.json'),exported=await download(page,'#inspect-export',file);
  assert.deepEqual(exported.results[0].report,report);
  await importReport(page,file);
  assert.equal(await page.locator('#frame-axis').inputValue(),'time');
  assert.equal(await page.locator('#audio-packets-optional').evaluate(el=>el.open),false);
  await page.locator('#audio-packets-optional > summary').click();
  assert.ok(await page.locator('#audio-packets-1 canvas').isVisible());
  assert.equal(await page.locator('#bitrate-optional').evaluate(el=>el.open),true);
  await page.screenshot({path:path.join(dir,'packet-distribution.png'),fullPage:true});
  const legacy=structuredClone(report);for(const track of legacy.tracks)delete track.packetDistribution;
  const legacyFile=path.join(dir,'legacy-packets.json');await saveImportFixture(legacyFile,legacy);
  await importReport(page,legacyFile);
  await page.locator('#audio-packets-optional > summary').click();
  assert.equal(await page.locator('[id^="audio-packets-"] canvas').count(),0);
  assert.equal(await page.getByText(/此旧报告未保存音轨逐包数据/).count(),2);
  assert.ok(await page.locator('#audio-1 canvas').isVisible());
  await page.screenshot({path:path.join(dir,'legacy-packet-distribution.png'),fullPage:true});
});

scenario('[portable] 0.5 export and 0.4 import restore measured frames without queuing or changing the report',async({page,app,dir})=>{
  const {report}=await analyze(page,app),file=path.join(dir,'round-trip.json');
  const saved=await download(page,'#inspect-export',file);
  await page.reload();await page.waitForFunction(()=>document.querySelector('#environment')?.textContent.includes('ffmpeg version'));
  const before=(await app.request('status')).jobs.length;
  await importReport(page,file);
  await page.locator('#inspect-details').getByRole('heading',{name:'帧结构与 GOP',exact:true}).waitFor();
  const restored=await download(page,'#inspect-export',path.join(dir,'restored.json'));
  assert.deepEqual(restored.results[0].report,report);assert.deepEqual(saved.results[0].report,report);
  // Compatibility envelope around real measurements; not a historical measurement fixture.
  const legacy=JSON.parse(await readFile(file,'utf8'));legacy.formatVersion='0.4';
  const legacyFile=path.join(dir,'compatible-04.json');await writeFile(legacyFile,JSON.stringify(legacy));
  await importReport(page,legacyFile);await page.waitForFunction(()=>document.querySelector('#task-message')?.textContent.includes('已导入 compatible-04.json'));
  const rewritten=await download(page,'#inspect-export',path.join(dir,'rewritten-05.json'));
  assert.deepEqual(rewritten.results[0].report,report);assert.equal(JSON.parse(await readFile(legacyFile,'utf8')).formatVersion,'0.4');
  assert.equal((await app.request('status')).jobs.length,before);
});

scenario('[portable-repeat] saved generic repeat evidence and optional metadata survive GUI import and export',async({page,app,dir})=>{
  // Protocol fixture, not a claimed media measurement or newly supported calculation backend.
  const report=repeatReportFixture({algorithm:'sha512',encoding:'base64'});report.extensions={example:{note:'preserve this optional metadata',values:[1,null,'text']}};
  report.repeatAnalysis.effectiveFrameRate={method:'adjacent-exact-presentation-span/v1',fps:12.5};
  const value=makePortable({results:[{entryId:'saved-repeat',report}],applicationVersion:'protocol-fixture'}),file=path.join(dir,'saved-repeat.json');
  await writeFile(file,JSON.stringify(value));const before=(await app.request('status')).jobs.length;
  await importReport(page,file);await page.getByRole('heading',{name:'保存的重复帧结果',exact:true}).waitFor();
  const saved=page.locator('#inspect-details > .section').filter({has:page.getByRole('heading',{name:'保存的重复帧结果',exact:true})}).locator(':scope > .report-section-body');
  assert.equal(await saved.evaluate(el=>el.open),false);
  await saved.locator(':scope > summary').click();
  assert.doesNotMatch(await saved.innerText(),/相邻精确重复帧数/);
  const rateCard=saved.locator('#repeat-effective-frame-rate');
  assert.equal(await rateCard.locator('span').first().innerText(),'有效帧率（相邻精确判重）');
  assert.equal(await rateCard.locator('strong').innerText(),'12.5 fps');
  await saved.getByText('重复计数',{exact:true}).click();
  assert.match(await saved.innerText(),/相邻精确重复帧数/);
  const restored=await download(page,'#inspect-export',path.join(dir,'saved-repeat-restored.json'));
  assert.deepEqual(restored.results[0].report,report);assert.deepEqual(restored.requires,['frame-digest/1','repeat/2']);
  assert.equal((await app.request('status')).jobs.length,before);
});

scenario('[portable-invalid] damaged real export is rejected and the currently visible measured report survives',async({page,app,dir})=>{
  const {report}=await analyze(page,app),file=path.join(dir,'original.json');
  const saved=await download(page,'#inspect-export',file);
  saved.schema='MediaScope/unsupported';const broken=path.join(dir,'deliberately-corrupted.json');
  await writeFile(broken,JSON.stringify(saved));await importReport(page,broken);
  await page.waitForFunction(()=>document.querySelector('#task-label')?.textContent==='任务未完成');
  const after=await download(page,'#inspect-export',path.join(dir,'after-rejection.json'));
  assert.deepEqual(after.results[0].report,report);
  const future=JSON.parse(await readFile(file,'utf8'));future.formatVersion='0.6';
  const futureFile=path.join(dir,'future-version.json');await writeFile(futureFile,JSON.stringify(future));await importReport(page,futureFile);
  await page.waitForFunction(()=>document.querySelector('#task-label')?.textContent==='任务未完成');
  assert.match(await page.locator('#task-message').innerText(),/不支持的 JSON 格式或版本/);
  assert.deepEqual((await download(page,'#inspect-export',path.join(dir,'after-future-rejection.json'))).results[0].report,report);
});

scenario('[queue-plans] GUI captures actual inputs; plan export/import preserves order while remaining paused',async({page,app,dir})=>{
  for(const file of [media.source,media.candidate]){
    await page.locator('#file').fill(file);
    const queued=page.waitForResponse(r=>r.url().endsWith('/api/jobs')&&r.request().method()==='POST');
    await page.locator('#enqueue-analyze').click();await queued;
  }
  let state=await app.request('status');assert.equal(state.queueRunning,false);assert.equal(state.jobs.length,2);
  assert.deepEqual(state.jobs.map(j=>j.file),[media.source,media.candidate]);
  const plans=await app.request('plans');
  await page.locator('#export-result-scope').selectOption('none');await page.locator('#export-plan-scope').selectOption('all');
  const file=path.join(dir,'actual-plan.json'),exported=await download(page,'#export-portable',file);
  assert.deepEqual(exported.plans,plans.plans);assert.deepEqual(exported.results,[]);
  await page.locator('#import-results').uncheck();await page.locator('#import-plan-mode').selectOption('replace');
  await importReport(page,file);
  await page.waitForFunction(()=>document.querySelector('#task-message')?.textContent.includes('已导入'));
  state=await app.request('status');assert.equal(state.queueRunning,false);
  const after=await app.request('plans');assert.deepEqual(after.plans.map(p=>p.input),plans.plans.map(p=>p.input));
});

scenario('[tab-retention] actual analysis canvas remains the same DOM node after completing a comparison',async({page,app})=>{
  await analyze(page,app);const canvas=await page.locator('#frame-plot canvas').elementHandle();
  await page.locator('[data-mode="compare"]').click();await page.locator('#reference').fill(media.source);
  await page.locator('#candidate').fill(media.source);await page.locator('#confirm').check();await runTask(page,app,'#compare');
  await page.locator('[data-mode="inspect"]').click();
  assert.equal(await canvas.evaluate(el=>el===document.querySelector('#frame-plot canvas')),true);
});

scenario('[sidebar] asynchronous report completion leaves every visible sidebar link with an existing target',async({t,page,app,dir})=>{
  if(!requireFeature(t,await page.locator('.floating-nav').count()>0,'report sidebar'))return;
  await analyze(page,app);
  // A bounded condition check, independent of the application's timer or generation duration.
  await page.waitForFunction(()=>{
    const links=[...document.querySelectorAll('.floating-nav a')];
    return links.some(a=>a.textContent.includes('帧结构'))&&links.every(a=>document.getElementById(a.hash.slice(1)));
  },undefined,{timeout:3000}).catch(e=>{if(e.name!=='TimeoutError')throw e});
  const links=await page.locator('.floating-nav a').evaluateAll(links=>links.map(a=>({label:a.textContent,hash:a.hash,targetExists:!!document.getElementById(a.hash.slice(1))})));
  await writeFile(path.join(dir,'sidebar-links.json'),JSON.stringify(links,null,2));
  assert.ok(links.some(a=>a.label.includes('帧结构'))&&links.every(a=>a.targetExists),JSON.stringify(links));
  const chapter=links.find(a=>a.label.includes('帧结构'));
  await page.locator('.floating-nav a').filter({hasText:'帧结构与 GOP'}).click();
  assert.equal(new URL(page.url()).hash,chapter.hash,'the first sidebar click navigates to the actual rendered heading');
});

scenario('[compact-task] an actual submission failure never reuses a hidden phase from the previous task',async({t,page,app})=>{
  if(!requireFeature(t,await page.locator('#toggle-island').count()>0,'compact task status'))return;
  await analyze(page,app);await page.locator('#toggle-island').click();
  await page.locator('[data-mode="compare"]').click();
  await page.locator('#reference').fill('does-not-exist.mp4');
  await page.locator('#candidate').fill(media.source);await page.locator('#confirm').check();await page.locator('#compare').click();
  await page.waitForFunction(()=>document.querySelector('#task-label')?.textContent==='任务未完成');
  await page.waitForFunction(()=>document.querySelector('#island-brief-text')?.textContent.includes('任务未完成'));
  assert.doesNotMatch(await page.locator('#island-brief-text').textContent(),/阶段\s*\d/);
});

scenario('[theme] theme toggle overrides the system, survives reload and returns to following the system',async({page})=>{
  const toggle=page.locator('#theme-toggle'),html=page.locator('html');
  const background=()=>page.locator('body').evaluate(el=>getComputedStyle(el).backgroundColor);
  assert.equal(await html.getAttribute('data-theme'),null);
  assert.equal(await page.locator('#theme-icon-system').isVisible(),true);
  const dark=await background();
  await toggle.click();
  assert.equal(await html.getAttribute('data-theme'),'light');
  assert.equal(await page.locator('#theme-icon-light').isVisible(),true);
  const light=await background();assert.notEqual(light,dark);
  await toggle.click();
  assert.equal(await html.getAttribute('data-theme'),'dark');
  assert.equal(await page.locator('#theme-icon-dark').isVisible(),true);
  await page.emulateMedia({colorScheme:'light'});
  assert.equal(await background(),dark,'explicit dark mode overrides a light system');
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('#environment')?.textContent.includes('ffmpeg version'));
  assert.equal(await html.getAttribute('data-theme'),'dark');
  assert.equal(await page.locator('#theme-icon-dark').isVisible(),true);
  assert.equal(await background(),dark);
  await toggle.click();
  assert.equal(await html.getAttribute('data-theme'),null);
  assert.equal(await page.locator('#theme-icon-system').isVisible(),true);
  assert.equal(await background(),light);
  await page.emulateMedia({colorScheme:'dark'});
  assert.equal(await background(),dark,'system mode responds to an operating-system theme change');
});

scenario('[theme] actual report text and enabled actions remain readable in each advertised theme',async({t,page,app,dir})=>{
  const supported=await page.locator('html').evaluate(el=>getComputedStyle(el).colorScheme);
  const modes=supportedThemeModes(supported);
  if(!requireFeature(t,modes.length>0&&modes.every(mode=>supported.split(/\s+/).includes(mode)),'declared light and dark themes'))return;
  await analyze(page,app);
  for(const colorScheme of modes){
    await page.emulateMedia({colorScheme});
    // Wait for actual CSS transitions, otherwise a light-theme check may read the preceding dark colors.
    await page.evaluate(async()=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const controls=[...document.querySelectorAll('#inspect-panel button, #frame-detail, #inspect-details pre, #inspect-details .notice')];
      controls.forEach(el=>getComputedStyle(el).color);
      await Promise.all(controls.flatMap(el=>el.getAnimations().map(animation=>animation.finished.catch(()=>{}))));
    });
    const colors=await page.locator('#inspect-panel button:enabled, #frame-detail, #inspect-details pre, #inspect-details .notice').evaluateAll(elements=>elements.filter(el=>el.getClientRects().length>0).flatMap(el=>{
      // Check every gradient stop behind translucent panels, rather than treating
      // a transparent backgroundColor as the actual background of the text.
      const rgba=value=>{
        if(!/^rgba?\(/.test(value))throw Error('Unsupported contrast color: '+value);
        return value.match(/[\d.]+/g).map(Number);
      };
      const over=(color,background)=>background.map((v,i)=>color[i]*(color[3]??1)+v*(1-(color[3]??1)));
      const chain=[];for(let parent=el;parent;parent=parent.parentElement)chain.push(getComputedStyle(parent));
      let backgrounds=[[255,255,255]];
      for(const css of chain.reverse()){
        backgrounds=backgrounds.map(background=>over(rgba(css.backgroundColor),background));
        if(css.backgroundImage!=='none'){
          if(!css.backgroundImage.startsWith('linear-gradient('))throw Error('Unsupported contrast background: '+css.backgroundImage);
          const stops=css.backgroundImage.match(/rgba?\([^)]*\)/g);
          if(!stops?.length)throw Error('Gradient has no measurable sRGB stops');
          backgrounds=backgrounds.flatMap(background=>stops.map(stop=>over(rgba(stop),background)));
        }
      }
      const foreground=rgba(getComputedStyle(el).color);
      return backgrounds.map((background,i)=>({label:(el.id||el.className||el.textContent.trim())+' / background '+i,foreground:`rgb(${over(foreground,background).join(', ')})`,background:`rgb(${background.join(', ')})`}));
    }));
    assert.ok(colors.length>0);
    await writeFile(path.join(dir,'theme-'+colorScheme+'.json'),JSON.stringify({samples:colors},null,2));
    const lum=s=>s.match(/[\d.]+/g).slice(0,3).map(Number).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4).reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0);
    for(const c of colors){const a=lum(c.foreground),b=lum(c.background),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);assert.ok(ratio>=4.5,`${colorScheme} ${c.label}: foreground ${c.foreground}, background ${c.background}, contrast ${ratio.toFixed(2)}`)}
  }
});
