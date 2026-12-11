// Mechanical dial artwork adapted from the supplied offline tomato clock.
window.createTomatoDial = function(canvas) {
  const W=552,H=424,TAU=Math.PI*2,CX=276,R=203;
  const ctx=canvas.getContext('2d',{alpha:true});
  const dialLayer=document.createElement('canvas'); dialLayer.width=W*2; dialLayer.height=H*2;
  const mark=dialLayer.getContext('2d',{alpha:true});
  const shellMask=new Image(); shellMask.src='assets/pomodoro/tomato-mask.png';
  const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
  const shortest=v=>((v+30)%60+60)%60-30;
  let seamPoints=[], clockReady=false, lastSetting=25;
async function loadSeam(){seamPoints=[[76,259.52],[80,260.82],[84,262.96],[88,265.07],[92,267.05],[96,268.92],[100,270.66],[104,272.29],[108,273.81],[112,275.23],[116,276.56],[120,277.79],[124,278.93],[128,279.99],[132,280.98],[136,281.9],[140,282.75],[144,283.54],[148,284.28],[152,284.97],[156,285.61],[160,286.21],[164,286.78],[168,287.32],[172,287.84],[176,288.33],[180,288.8],[184,289.25],[188,289.67],[192,290.06],[196,290.44],[200,290.79],[204,291.12],[208,291.43],[212,291.71],[216,291.98],[220,292.22],[224,292.44],[228,292.64],[232,292.82],[236,292.98],[240,293.12],[244,293.24],[248,293.34],[252,293.42],[256,293.48],[260,293.52],[264,293.55],[268,293.55],[272,293.53],[276,293.5],[280,293.45],[284,293.37],[288,293.28],[292,293.17],[296,293.04],[300,292.89],[304,292.73],[308,292.54],[312,292.34],[316,292.11],[320,291.87],[324,291.61],[328,291.33],[332,291.03],[336,290.71],[340,290.37],[344,290.02],[348,289.64],[352,289.25],[356,288.84],[360,288.41],[364,287.95],[368,287.49],[372,287.0],[376,286.49],[380,285.96],[384,285.42],[388,284.84],[392,284.23],[396,283.55],[400,282.81],[404,281.98],[408,281.06],[412,280.06],[416,278.99],[420,277.87],[424,276.73],[428,275.59],[432,274.42],[436,273.19],[440,271.84],[444,270.32],[448,268.55],[452,266.49],[456,264.06],[460,261.22],[464,257.91],[468,254.07],[472,250.09]];clockReady=true;}
  function seamAt(x){
    if(!seamPoints.length){const q=(x-CX)/205;return 247+46*Math.sqrt(Math.max(0,1-q*q));}
    const clamped=clamp(x,seamPoints[0][0],seamPoints[seamPoints.length-1][0]);
    const i=clamp(Math.floor((clamped-seamPoints[0][0])/4),0,seamPoints.length-2);
    const [x0,y0]=seamPoints[i], [x1,y1]=seamPoints[i+1];
    return y0+(y1-y0)*(clamped-x0)/(x1-x0);
  }

  function paintStroke(a,major){
    const front=Math.cos(a);if(front<.31)return;
    const sine=Math.sin(a),x0=CX+R*sine;
    const y0=seamAt(x0)+2.7;
    const L=(major?25:12.5)*(.58+.42*front);
    const level=clamp((front-.31)/.25,0,1),alpha=(.60+.36*front)*level;
    // The pointer ends at y=309.6. Its reference graduation is exposed ONLY
    // below the tip with a 4px clear gap, so no white line intersects the metal.
    const isolation=1-clamp((Math.abs(a)-.032)/.070,0,1);
    const eased=isolation*isolation*(3-2*isolation);
    const tStart=major?eased*clamp((314-y0)/L,0,.83):0;
    const point=t=>({x:CX+(x0-CX)*(1-(.017+.026*(1-front))*t*t), y:y0+L*t+2.0*Math.abs(sine)*t*t});
    mark.save();mark.globalAlpha=alpha;mark.lineCap='round';
    for(let layer=0;layer<2;layer++){
      mark.beginPath();for(let j=0;j<=8;j++){
        const tj=tStart+(1-tStart)*j/8;
        let p=point(tj);if(layer===0){p.x+=.55;p.y+=.75;}
        if(j===0)mark.moveTo(p.x,p.y);else mark.lineTo(p.x,p.y);
      }
      mark.lineWidth=major?(layer===0?2.4:1.5):(layer===0?1.7:1.05);
      mark.strokeStyle=layer===0?'#8c291b':major?'#ffdfc7':'#f6c4ae';
      mark.stroke();
    }
    mark.restore();
  }
  function paintLabel(a,m,setting){
    const front=Math.cos(a);if(front<.465)return;
    const sin=Math.sin(a),x0=CX+R*sin;
    const y0=seamAt(x0)+2.7;
    const lineLength=25*(.58+.42*front);
    const x=CX+(x0-CX)*.936,y=y0+lineLength+19*(.84+.16*front);
    const opacity=clamp((front-.455)/.28,0,1);
    let text=m===0?((setting>59.45)?'60':(setting<.55?'0':'60')):String(m);
    mark.save();mark.globalAlpha=.95*opacity;
    mark.translate(x,y);mark.rotate(-sin*.046);
    mark.scale(.50+.50*front,.82+.18*front);
    mark.font='17px -apple-system,BlinkMacSystemFont,Arial,sans-serif';
    mark.textAlign='center';mark.textBaseline='middle';
    mark.shadowColor='#6b170b';mark.shadowBlur=1.3;mark.shadowOffsetY=1.1;
    mark.fillStyle='#ffdbc4';mark.fillText(text,0,0);
    mark.restore();
  }
  function drawPointer(){
    // One continuous, small brushed-steel needle bolted to the stationary rim.
    // V3 mistakenly left a photographed white clip in the shell underneath.
    // That clip has been removed from the new base asset (v4).
    ctx.save();
    ctx.shadowColor='rgba(36,16,11,.45)';ctx.shadowBlur=1.8;ctx.shadowOffsetY=1.2;
    const edge=new Path2D();
    edge.moveTo(268.9,279.5);
    edge.quadraticCurveTo(269.6,277.6,272.2,277.2);
    edge.quadraticCurveTo(276,276.6,279.8,277.2);
    edge.quadraticCurveTo(282.4,277.6,283.1,279.5);
    edge.lineTo(282.4,285.2);
    edge.lineTo(277.4,308.2);
    edge.quadraticCurveTo(276.2,310.7,275.1,308.2);
    edge.lineTo(269.6,285.2);
    edge.closePath();
    const steel=ctx.createLinearGradient(268.5,0,283,0);
    steel.addColorStop(0,'#766d66');
    steel.addColorStop(.13,'#d0d0c9');
    steel.addColorStop(.28,'#fffef9');
    steel.addColorStop(.49,'#e8e8e2');
    steel.addColorStop(.72,'#a4a39d');
    steel.addColorStop(.89,'#f0f1eb');
    steel.addColorStop(1,'#645c57');
    ctx.fillStyle=steel;ctx.fill(edge);
    ctx.shadowBlur=0;ctx.shadowOffsetY=0;
    ctx.strokeStyle='#695f57';ctx.lineWidth=.62;ctx.stroke(edge);
    // A narrow highlight emphasizes the stamped metal face, without
    // the extra white rectangular badge or black hand-drawn top seam.
    ctx.beginPath();ctx.moveTo(271,280);ctx.quadraticCurveTo(276,278.4,280.6,280);
    ctx.strokeStyle='rgba(255,255,255,.9)';ctx.lineWidth=.85;ctx.stroke();
    ctx.beginPath();ctx.moveTo(273,284);ctx.lineTo(275.8,304.8);
    ctx.strokeStyle='rgba(255,255,255,.42)';ctx.lineWidth=.55;ctx.stroke();
    ctx.restore();
  }
  function drawDial(setting){
    // Draw scratches to a separate surface; mask the lower spherical shell to remove all outside marks.
    mark.setTransform(2,0,0,2,0,0);mark.clearRect(0,0,W,H);
    mark.globalCompositeOperation='source-over';
    for(let m=0;m<60;m++){
      const a=shortest(m-setting)*TAU/60;
      if(Math.abs(a)>1.29)continue;
      paintStroke(a,m%5===0);
    }
    for(let m=0;m<60;m+=5){
      const a=shortest(m-setting)*TAU/60;
      if(Math.abs(a)>1.14)continue;
      paintLabel(a,m,setting);
    }
    if(shellMask.complete&&shellMask.naturalWidth){
      mark.globalCompositeOperation='destination-in';
      mark.drawImage(shellMask,0,0,W,H);
      mark.globalCompositeOperation='source-over';
    }
    ctx.setTransform(2,0,0,2,0,0);ctx.clearRect(0,0,W,H);
    ctx.drawImage(dialLayer,0,0,W,H);
    drawPointer();
  }

  loadSeam();
  shellMask.addEventListener('load',()=>drawDial(lastSetting),{once:true});
  return value => { lastSetting=value; drawDial(value); };
};
