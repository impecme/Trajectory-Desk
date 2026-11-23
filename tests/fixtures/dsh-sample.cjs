// Deterministic, invented conversations for the browser and Windows reader tests.
function sample(extended=false){
  const start=Date.UTC(2025,0,1);
  const rows=[{type:"session",version:4,id:"reader-fixture",createdAt:start},
    {type:"session/title",data:{title:"采样日志检查"}}];
  function add(type,time,data,extra={}){
    const seq=rows.length;
    rows.push({seq,type,time,data,...extra});
    return seq;
  }
  for(let turn=1;turn<=(extended?8:6);turn++){
    const t=start+turn*10000+(turn>=5?7200000:0);
    add("turn/start",t,{turn,step:1});
    add("user/message",t+1,{turn,step:1,message:{content:turn===6?"汇总样本读数":"检查样本 "+turn}});
    for(let step=1;step<=35;step++){
      const at=t+step*40;
      const compact=turn===2 && step===3, selected=turn===5 && step===15;
      const callId=compact?"sample-compact":selected?"sample-selected":"sample-"+turn+"-"+step;
      add("tool/call",at,{turn,step,callId,name:"read",arguments:{path:selected?"sample.txt":"sample-"+step+".txt"}});
      const result={turn,step,message:{toolCallId:callId,content:[{type:"text",text:compact?"原始样本读数内容":"样本读数"}]}};
      const seq=add("tool/result",at+(compact?19:18),result);
      if(compact){
        add("compaction/prune",at+20,{turn,step,shadowedSeqs:[seq]});
        add("tool/result",at+21,{turn,step,message:{toolCallId:callId,content:[{type:"text",text:"摘要"}]}},
          {surfaceOp:{op:"replace",startSeq:seq,endSeq:seq}});
      }
    }
    add("assistant/message",t+1450,{turn,message:{id:"reply-"+turn,content:"已检查",usage:{totalTokens:100}}});
    if(turn!==6 || extended){
      const reason=turn===1?"max-tokens":turn===5?{kind:"aborted",reason:{kind:"user"}}:"completed";
      add("turn/end",t+1500,{turn,reason});
    }
  }
  return rows;
}
function sampleFile(extended=false){
  const text=sample(extended).map(row=>JSON.stringify(row)).join("\n");
  return {name:"sample.jsonl",mimeType:"application/x-ndjson",buffer:Buffer.from(text)};
}
function sampleBookmark(){
  const seed={name:"sample.jsonl",entries:[{name:"sample.jsonl",text:sampleFile().buffer.toString()}],
    position:{version:1,view:"trace",query:"sample.txt",selection:{kind:"tool",callId:"sample-selected"}}};
  return {name:"sample.html",mimeType:"text/html",buffer:Buffer.from('<script type="application/json" id="payload">'+JSON.stringify(seed)+'</script>')};
}
module.exports={sample,sampleFile,sampleBookmark};
