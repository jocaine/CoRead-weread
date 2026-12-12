import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openChatStore } from '../lib/chat-store.js'
import { manageReading, listReadingSummaries, getReadingDocument, readingConversationAnnotation } from '../lib/guided-reading-document.js'
import { normalizeReplyAnnotations } from '../lib/reply-annotations.js'
const conv='book1234567890'
const reading={scope:'选中范围',title:'书',sourceText:'原文。',introduction:'解释。',sections:[{kind:'pass',from:1,to:1,title:'背景',reason:'可概括',body:'讲解。'}]}
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'coread-reading-manage-'));const store=openChatStore(path.join(dir,'chat.db'));t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true})});const q=store.insertMessage({conv,role:'user',content:'代读请求',ts:1,status:'ok',bookId:conv,selectedText:'原文。',payload:{guidedReading:{version:1,scope:'selection',input:'原文。',intent:'了解主旨'}}});const id=store.insertMessage({conv,role:'assistant',content:'讲解',ts:2,status:'ok',replyTo:q,payload:{guidedReading:reading}});return{store,id}}
test('重生复用范围与意图且不重复排队，成功替换旧标签，删除不复活旧标签',t=>{
 const{store,id}=fixture(t);const job=manageReading(store,id,'regenerate')
 assert.equal(manageReading(store,id,'regenerate').questionId,job.questionId)
 const payload=JSON.parse(store.getMessage(job.questionId).payload)
 assert.equal(payload.guidedReading.input,'原文。');assert.equal(payload.guidedReading.intent,'了解主旨')
 assert.deepEqual(listReadingSummaries(store,conv).map(r=>r.id),[id])
 const next=store.insertMessage({conv,role:'assistant',content:'新结果',ts:3,status:'ok',replyTo:job.questionId,payload:{guidedReading:{...reading,regeneratesReadingId:id}}})
 assert.deepEqual(listReadingSummaries(store,conv).map(r=>r.id),[next])
 manageReading(store,next,'delete-result');assert.equal(listReadingSummaries(store,conv).length,0)
 assert.ok(store.getMessage(next),'保留已有对话注释的出处')
})
test('代读注释进入现有对话注释格式，发出前不创建聊天，来源不得伪造',t=>{
 const{store,id}=fixture(t),doc=getReadingDocument(store,id),count=store.listMessages().length
 const queued=readingConversationAnnotation(doc,{block:'intro',start:0,end:2,quote:'解释',comment:'为什么？'})
 const result=normalizeReplyAnnotations([queued.annotation],{store,conv})
 assert.equal(queued.conversation,conv);assert.equal(result[0].source.format,'guided-reading-text-v1');assert.equal(result[0].comment,'为什么？')
 assert.equal(store.listMessages().length,count)
 const fake=structuredClone(queued.annotation);fake.source.text='伪造';fake.text='伪造'
 assert.throws(()=>normalizeReplyAnnotations([fake],{store,conv}),/不符/)
})
