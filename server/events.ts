import {createParser} from 'eventsource-parser'
import {WebSocketServer,WebSocket} from 'ws'
import type {Server} from 'node:http'
import {setTimeout as sleep} from 'node:timers/promises'
import {emit,pool,read,tx} from './store.ts'
import {who} from './auth.ts'
import {change,terminal} from './accounts.ts'
import {trigger} from './agent.ts'
import {failed,iso,markSent,notify} from './outbox.ts'

export function accept(s:any,event:any){
  const {type,eventId,groupId,accountId,platformUserId,msgId,senderPlatformUserId,clientMsgId}=event
  if(!Number.isSafeInteger(eventId)||Object.hasOwn(s.seen,eventId))return
  s.seen[eventId]=true
  s.cursor=Math.max(s.cursor,eventId)
  if(type==='account_status'){
    if(s.accounts[accountId]&&terminal(event.status))change(s,s.accounts[accountId],event.status)
    return
  }
  const out=clientMsgId&&s.messages[clientMsgId]
  if(type==='message_sent'){markSent(s,out,event);return}
  if(type==='message_failed'){failed(s,out,event.code);return}
  const g=Object.values<any>(s.groups).find(g=>g.gatewayGroupId===groupId)
  if(!g)return
  const accounts=Object.values<any>(s.accounts)
  if(type==='member_joined'||type==='member_left'){
    if(g.status==='left')return
    const a=accounts.find(a=>a.platformUserId===platformUserId)
    const key=g.id+':'+platformUserId
    s.memberVersions??={}
    if(s.memberVersions[key]>eventId)return
    s.memberVersions[key]=eventId
    if(type==='member_left')g.members=g.members.filter((m:any)=>m.platformUserId!==platformUserId)
    else if(!terminal(a?.status)&&!g.members.some((m:any)=>m.platformUserId===platformUserId))
      g.members.push({accountId:a?.id??null,platformUserId,role:'member'})
    emit(s,'membership',{groupId:g.id})
  }
  if(type!=='message')return
  const existing=Object.values<any>(s.messages).find(m=>m.groupId===g.id&&m.msgId===msgId)
  if(existing){
    // A send receipt can be persisted before the gateway echoes its media.
    if(!existing.mediaUrl&&event.mediaUrl)existing.mediaUrl=event.mediaUrl
    return
  }
  const isOwn=accounts.some(a=>a.platformUserId===senderPlatformUserId)
  const item={groupId:g.id,msgId,senderPlatformUserId,isOwn,clientMsgId:null,sentAt:iso(event.sentAt),
    text:event.text,mediaUrl:event.mediaUrl,localFilePath:null,deliveryStatus:isOwn?'sent':null,failCode:null}
  s.messages['in:'+g.id+':'+msgId]=item
  notify(s,item)
  if(!isOwn)trigger(s,g,item)
}

export async function stream(signal:AbortSignal, wakeMedia?:()=>void){
  while(!signal.aborted){
    try{
      // Replay the log on reconnect. Sequence numbers increase but may have gaps or arrive out of order.
      const known=await read(s=>s.seen)
      const res=await fetch(process.env.GATEWAY_URL+'/events?since=0',{signal})
      if(!res.ok||!res.body)throw Error('stream unavailable')
      const queue:any[]=[]
      const parser=createParser({onEvent(ev){const data=JSON.parse(ev.data);if(!Object.hasOwn(known,data.eventId))queue.push(data)}})
      const decoder=new TextDecoder()
      for await(const chunk of res.body){
        parser.feed(decoder.decode(chunk,{stream:true}))
        if(!queue.length)continue
        const batch=queue.splice(0)
        let retried=false
        while(!signal.aborted){
          try{
            await tx(s=>{
              if(retried)emit(s,'inconsistency',{kind:'storage',ref:String(batch[0].eventId),message:'事件已重试写入'})
              for(const ev of batch)accept(s,ev)
            })
            if(batch.some(ev=>ev.type==='message'&&ev.mediaUrl))wakeMedia?.()
            break
          }catch(e){console.error('event write retry',e);retried=true;await sleep(300)}
        }
      }
    }catch(e){if(!signal.aborted)console.warn('Reconnecting gateway',String(e))}
    await sleep(350)
  }
}

export function attachSocket(server:Server){
  const ws=new WebSocketServer({noServer:true,maxPayload:8192})
  server.on('upgrade',(req,socket,head)=>{
    if(req.url!=='/ws')return
    if(req.headers.origin&&req.headers.origin.split('/')[2]!==req.headers.host){socket.destroy();return}
    ws.handleUpgrade(req,socket,head,c=>ws.emit('connection',c,req))
  })
  ws.on('connection',socket=>{
    const timeout=setTimeout(()=>socket.close(1008),5000)
    let busy=false,last=0,token=''
    async function pump(){
      if(busy||!token||socket.readyState!==WebSocket.OPEN)return
      busy=true
      try{
        if(!await who(token))return socket.close(4001)
        const {rows}=await pool.query('SELECT seq,type,payload FROM console_events WHERE seq>$1 ORDER BY seq LIMIT 200',[last])
        for(const row of rows){last=Number(row.seq);socket.send(JSON.stringify({...row,seq:last}))}
      }catch{socket.close(1011)}finally{busy=false}
    }
    const interval=setInterval(pump,300)
    socket.once('message',async raw=>{
      try{
        const auth=JSON.parse(raw.toString())
        if(auth.type!=='auth'||typeof auth.accessToken!=='string'||!await who(auth.accessToken))throw Error()
        last=Number.isSafeInteger(auth.sinceSeq)&&auth.sinceSeq>=0?auth.sinceSeq:await read(s=>s.seq)
        token=auth.accessToken
        clearTimeout(timeout)
        socket.send(JSON.stringify({type:'auth',success:true,seq:last}))
        void pump()
      }catch{socket.send(JSON.stringify({type:'auth',success:false}));socket.close(4001)}
    })
    socket.on('close',()=>{clearInterval(interval);clearTimeout(timeout)})
    socket.on('error',()=>socket.terminate())
  })
  return ()=>{for(const socket of ws.clients)socket.terminate();ws.close()}
}
