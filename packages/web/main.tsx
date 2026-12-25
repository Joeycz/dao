import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight, ArrowUp, CalendarDays, ChevronDown, Cpu, Eye, EyeOff,
  FilePenLine, KeyRound, ListChecks, LogOut, ShieldCheck, WifiOff, X,
} from 'lucide-react'
import type { Snapshot } from '../shared/protocol.ts'
import { requestId, useServer, type Post } from './client.ts'
import { Timeline } from './Timeline.tsx'
import './style.css'

function Pair({ post }: { post: Post }) {
  const [token, setToken] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  return <main className="welcome">
    <img className="art" src="/landscape.svg" alt="" />
    <h1>连接你的 Dao</h1>
    <p>输入服务器生成的配对密钥，接续你的对话。</p>
    <form className="pair" onSubmit={async event => {
      event.preventDefault()
      if (!token.trim() || busy) return
      setBusy(true)
      await post('/pair', { token: token.trim() })
      setBusy(false)
    }}>
      <label htmlFor="token">配对密钥</label>
      <div className="token">
        <KeyRound size={18} />
        <input id="token" autoComplete="off" spellCheck={false} type={show ? 'text' : 'password'}
          placeholder="粘贴配对密钥" value={token} onChange={event => setToken(event.target.value)} />
        <button type="button" onClick={() => setShow(!show)} aria-label={show ? '隐藏密钥' : '显示密钥'}>
          {show ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>
      <button className="primary" disabled={!token.trim() || busy}>{busy ? '配对中…' : '配对并进入'} <ArrowRight size={18} /></button>
      <small>可在服务器安装终端或 <code>.dao/pairing-key</code> 文件中查看密钥。</small>
    </form>
  </main>
}

const starters = [
  { Icon: CalendarDays, title: '规划一周', prompt: '帮我制定一份可执行的周计划。先问我本周的重点和时间安排。' },
  { Icon: ListChecks, title: '整理会议纪要', prompt: '请将以下会议记录整理成结论和待办清单，标注负责人和截止时间。\n' },
  { Icon: FilePenLine, title: '起草工作总结', prompt: '帮我起草一份工作总结，并保存为工作总结.md。以下是我的工作内容。\n' },
]

type Pending = { prompt: string, key: string }

function readPending(name: string): Pending | null {
  try {
    return JSON.parse(localStorage.getItem(name) || 'null')
  } catch {
    return null
  }
}

function Chat({ state, online, post }: { state: Snapshot, online: boolean, post: Post }) {
  const storageKey = 'dao:pending:' + state.instanceId
  const [pending, setPending] = useState(() => readPending(storageKey))
  const [draft, setDraft] = useState(pending?.prompt ?? '')
  const [retrying, setRetrying] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const empty = !state.jobs.length

  function submit() {
    if (!draft.trim() || pending || !state.configured) return
    const message = { prompt: draft.trim(), key: requestId() }
    try {
      localStorage.setItem(storageKey, JSON.stringify(message))
    } catch { /* Keep the in-memory copy if persistent storage is disabled. */ }
    setPending(message)
  }

  useEffect(() => {
    if (!pending || !online) return
    let closed = false
    let timer: number
    const send = async () => {
      const result = await post('/jobs', { prompt: pending.prompt }, pending.key)
      if (closed) return
      if (result === 'offline') {
        setRetrying(true)
        timer = window.setTimeout(send, 3000)
        return
      }
      if (readPending(storageKey)?.key === pending.key) localStorage.removeItem(storageKey)
      setRetrying(false)
      setPending(null)
      if (result === 'ok') setDraft('')
    }
    void send()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [pending, online, post, storageKey])

  useLayoutEffect(() => {
    const el = input.current!
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 'px'
  }, [draft])

  return <main className={empty ? 'welcome' : 'chat'}>
    {empty ? <>
      <img className="art" src="/landscape.svg" alt="" />
      <h1>今天想做点什么？</h1>
    </> : <Timeline jobs={state.jobs} post={post} />}
    <div className="column compose-area">
      {!state.configured && <p className="notice">请在服务器设置 <code>DEEPSEEK_API_KEY</code> 后重启服务，即可发送任务。</p>}
      <form className="composer" onSubmit={event => { event.preventDefault(); submit() }}>
        <textarea aria-label="消息" ref={input} rows={2} readOnly={!!pending} maxLength={16000}
          value={draft} placeholder={empty ? '把任务交给 Dao…' : '继续对话…'}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229
              && matchMedia('(pointer: fine)').matches) {
              event.preventDefault()
              submit()
            }
          }} />
        <div className="toolbar">
          <span role="status">
            {pending ? (!online || retrying ? '待发送 · 恢复连接后自动重试' : '发送中…') : <><Cpu size={16} />{state.model}</>}
          </span>
          <button className="primary" aria-label="发送" title="发送" disabled={!draft.trim() || !!pending || !state.configured}>
            <ArrowUp size={22} />
          </button>
        </div>
      </form>
      {empty && <div className="starters">
        {starters.map(({ Icon, title, prompt }) => <button key={title} disabled={!!pending} onClick={() => {
          setDraft(prompt)
          input.current?.focus()
        }}><Icon size={16} />{title}</button>)}
      </div>}
    </div>
  </main>
}

function App() {
  const { state, phase, post, error, setError } = useServer()
  const dialog = useRef<HTMLDialogElement>(null)
  const offline = phase === 'offline'

  return <>
    <header>
      <div className="brand"><img src="/dao.svg" width="33" height="33" alt="道" />Dao</div>
      {state && <button className="connection" onClick={() => dialog.current?.showModal()}>
        {offline ? <><WifiOff size={16} />正在重连</> : <><ShieldCheck size={17} />已连接</>}<ChevronDown size={14} />
      </button>}
    </header>
    {state ? <Chat key={state.instanceId} state={state} online={!offline} post={post} />
      : phase === 'pair' ? <Pair post={post} />
      : <main className="welcome" role="status">{offline ? '无法连接服务器，正在重试…' : '正在连接…'}</main>}
    {error && <div className="toast" role="alert">{error}<button aria-label="关闭提示" onClick={() => setError('')}><X size={17} /></button></div>}
    <dialog ref={dialog} aria-label="连接详情">
      <div className="dialog-title">连接详情<button aria-label="关闭" onClick={() => dialog.current?.close()}><X size={20} /></button></div>
      <dl>
        <dt>服务器</dt><dd>{location.origin}</dd>
        <dt>执行器</dt><dd>Pi</dd>
        <dt>模型</dt><dd>{state?.model}</dd>
      </dl>
      <button className="logout" onClick={() => { dialog.current?.close(); void post('/logout') }}><LogOut size={16} />退出此设备</button>
    </dialog>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
