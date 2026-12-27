<script lang="ts">
  import { onMount, onDestroy, afterUpdate } from 'svelte'
  import { appStore } from '../stores/app'
  import type { Message } from '../types'
  import { generateTTS, revokeTTSUrl } from '../services/tts'
  import { usageStore } from '../stores/usage'
  import { API_CONFIG } from '../config/api'
  import {
    applyAttempt,
    createRetry,
    isRetryDone,
    parseTurn,
    SYSTEM_PROMPT,
    type Retry,
  } from '../services/coaching'
  import RetryCard from './RetryCard.svelte'

  const {
    currentSession,
    status,
    speed,
    setStatus,
    addMessage,
    setError,
    error,
    addCorrection,
    setCorrectionOutcome,
  } = appStore

  let conversation: Message[] = []
  let audioChunks: Blob[] = []
  let isProcessingTurn = false
  let currentAudio: HTMLAudioElement | null = null
  let messagesContainer: HTMLDivElement | null = null
  let pendingTTS: { text: string; audioUrl: string } | null = null
  let isPlayingTTS = false
  let isPaused = false
  let playingMessageId: string | null = null
  let isRecording = false
  let retry: Retry | null = null
  let sessionActive = false
  let showDebug = false
  let logs: { time: string; level: 'info' | 'error' | 'warn'; msg: string }[] = []
  let translations = new Map<string, string>()
  let translatedMessageId: string | null = null
  let translatingMessageId: string | null = null
  let ipaCache = new Map<string, string>()
  let ipaMessageId: string | null = null
  let generatingIpaId: string | null = null

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !(window as any).MSStream

  // iOS Safari blocks programmatic .play() unless playback already started
  // inside a user gesture. Playing a silent WAV once on the first mic tap
  // unlocks programmatic playback for the rest of the session.
  let audioUnlocked = false

  function makeSilentWavUrl(): string {
    const rate = 8000
    const samples = rate / 10 // 0.1s
    const view = new DataView(new ArrayBuffer(44 + samples * 2))
    const writeStr = (offset: number, s: string) => {
      for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
    }
    writeStr(0, 'RIFF')
    view.setUint32(4, 36 + samples * 2, true)
    writeStr(8, 'WAVE')
    writeStr(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true) // PCM
    view.setUint16(22, 1, true) // mono
    view.setUint32(24, rate, true)
    view.setUint32(28, rate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    writeStr(36, 'data')
    view.setUint32(40, samples * 2, true)
    // Samples stay zero → silence
    return URL.createObjectURL(new Blob([view.buffer], { type: 'audio/wav' }))
  }

  function unlockAudio() {
    if (audioUnlocked) return
    try {
      const url = makeSilentWavUrl()
      const silent = new Audio(url)
      silent.volume = 0
      silent
        .play()
        .then(() => {
          audioUnlocked = true
          log('info', 'Audio unlocked for this session')
        })
        .catch((err) => log('warn', `Audio unlock failed: ${err?.message ?? err}`))
        .finally(() => URL.revokeObjectURL(url))
    } catch (err) {
      log('warn', `Audio unlock failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function log(level: 'info' | 'error' | 'warn', msg: string) {
    const time = new Date().toLocaleTimeString('en-GB', { hour12: false })
    logs = [...logs.slice(-99), { time, level, msg }]
    if (!isIOS) console.log(`[${level.toUpperCase()}] ${msg}`)
  }

  $: conversation = $currentSession?.messages ?? []

  afterUpdate(() => {
    if (messagesContainer) {
      messagesContainer.scrollTop = messagesContainer.scrollHeight
    }
  })

  onMount(() => {
    sessionActive = true
    setStatus('idle')
  })

  onDestroy(() => {
    cleanup()
  })

  async function initAudio(): Promise<MediaStream> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    })
    log('info', 'Mic stream acquired')
    return stream
  }

  function createMediaRecorder(stream: MediaStream): MediaRecorder {
    let mimeType = 'audio/aac'
    if (MediaRecorder.isTypeSupported('audio/mp4')) {
      mimeType = 'audio/mp4'
    } else if (!MediaRecorder.isTypeSupported('audio/aac')) {
      mimeType = ''
    }

    const mr = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)

    mr.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data)
    }

    return mr
  }

  function toggleRecording() {
    if (isPaused) stopPlayback()
    if (isProcessingTurn || isPlayingTTS) return

    if (isRecording) {
      stopRecording()
    } else {
      startRecording()
    }
  }

  let mediaRecorder: MediaRecorder | null = null

  function stopRecording() {
    if (!isRecording || !mediaRecorder) return
    isRecording = false
    log('info', 'Recording stopped')
    if (mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop()
    }
    setStatus('processing')
  }

  function startRecording() {
    if (!sessionActive || isRecording) return

    unlockAudio() // must run synchronously inside the tap gesture
    audioChunks = []
    isRecording = true
    setStatus('listening')
    log('info', 'Recording started')

    initAudio()
      .then((stream) => {
        mediaRecorder = createMediaRecorder(stream)
        mediaRecorder.start(100)

        mediaRecorder.onstop = () => {
          stream.getTracks().forEach((track) => track.stop())
          processAudio()
        }
      })
      .catch((err) => {
        log('error', `Mic access denied: ${err}`)
        isRecording = false
        setError('Microphone access denied.')
        setStatus('error')
      })
  }

  async function processAudio() {
    log('info', `processAudio: sessionActive=${sessionActive}, audioChunks=${audioChunks.length}`)
    if (!sessionActive) {
      log('warn', 'processAudio: sessionActive is false, returning')
      return
    }
    if (audioChunks.length === 0) {
      log('warn', 'processAudio: audioChunks is empty, returning')
      isProcessingTurn = false
      setStatus('idle')
      return
    }

    isProcessingTurn = true

    const audioBlob = new Blob(audioChunks)
    log('info', `Audio blob: ${audioBlob.size} bytes`)

    if (audioBlob.size < 1000) {
      log('warn', 'Audio too small, ignoring')
      isProcessingTurn = false
      setStatus('idle')
      return
    }

    try {
      const apiKey = import.meta.env.VITE_GROQ_API_KEY
      if (!apiKey) throw new Error('Groq API key not configured')

      log('info', 'Sending to Whisper...')
      const formData = new FormData()
      formData.append('file', audioBlob, 'audio.mp4')
      formData.append('model', API_CONFIG.whisperModel)
      if (retry) formData.append('language', 'en')

      const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: formData,
      })

      if (!response.ok) {
        const err = await response.json()
        throw new Error(err.error?.message || 'Whisper error')
      }

      const data = await response.json()
      const transcript = data.text?.trim() || ''
      usageStore.trackWhisper()
      log('info', `Whisper result: "${transcript}"`)

      if (!transcript) {
        log('warn', 'Empty transcript, returning to idle')
        isProcessingTurn = false
        setStatus('idle')
        return
      }

      if (!sessionActive) return
      if (retry) {
        await handleRetryAttempt(retry, transcript)
        return
      }

      addMessage({ role: 'user', content: transcript, transcript })
      log('info', 'Calling LLM...')
      await sendToLLM(transcript)
    } catch (err) {
      log('error', `STT error: ${err instanceof Error ? err.message : String(err)}`)
      isProcessingTurn = false
      setError(err instanceof Error ? err.message : 'STT failed')
      setStatus('error')
      setTimeout(() => setStatus('idle'), 2000)
    }
  }

  async function sendToLLM(userText: string) {
    const apiKey = import.meta.env.VITE_GROQ_API_KEY
    if (!apiKey) {
      log('error', 'Groq API key not configured')
      setError('Add VITE_GROQ_API_KEY to your .env file')
      setStatus('error')
      isProcessingTurn = false
      return
    }

    try {
      const messages = conversation.map((m) => ({ role: m.role, content: m.content }))

      log('info', 'Sending to LLM...')
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: API_CONFIG.llmModel,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            ...messages,
            { role: 'user', content: userText },
          ],
          temperature: 0.7,
          max_tokens: 1536,
          response_format: { type: 'json_object' },
        }),
      })

      if (!response.ok) {
        const err = await response.json()
        throw new Error(err.error?.message || 'Groq error')
      }

      const data = await response.json()
      const rawContent = data.choices[0]?.message?.content ?? ''
      usageStore.trackLLM()

      const { reply, corrections } = parseTurn(rawContent)
      log(
        'info',
        `LLM response: "${reply.substring(0, 50)}..." (${corrections.length} corrections)`
      )
      if (!sessionActive) return

      if (corrections.length === 0) {
        await deliverReply(reply)
        return
      }

      retry = createRetry(
        reply,
        corrections.map((c) => ({
          ...c,
          id: addCorrection({
            original: c.original,
            corrected: c.corrected,
            explanation: c.explanation,
          }),
        }))
      )
      isProcessingTurn = false
      setStatus('idle')
    } catch (err) {
      log('error', `LLM error: ${err instanceof Error ? err.message : String(err)}`)
      isProcessingTurn = false
      setError(err instanceof Error ? err.message : 'STT failed')
      setStatus('error')
      setTimeout(() => setStatus('idle'), 2000)
    }
  }

  async function deliverReply(reply: string, corrections: Message['corrections'] = []) {
    retry = null
    pendingTTS = null // a blocked answer must not play in place of the reply
    addMessage({ role: 'assistant', content: reply, corrections })
    playingMessageId = conversation[conversation.length - 1]?.id
    log('info', 'Generating TTS...')
    await playTTS(reply)
  }

  async function handleRetryAttempt(current: Retry, transcript: string) {
    const next = applyAttempt(current, transcript)
    if (isRetryDone(next)) {
      await finishRetry(next)
      return
    }
    retry = next
    await playAnswers(next)
  }

  async function finishRetry(done: Retry) {
    for (const { id, outcome } of done.items) {
      setCorrectionOutcome(id, outcome ?? 'skipped')
    }
    await deliverReply(
      done.reply,
      done.items.map(({ original, corrected }) => ({ original, corrected }))
    )
  }

  async function playAnswers(current: Retry) {
    const pending = current.items.filter((item) => !item.outcome)
    await playTTS(pending.map((item) => item.corrected).join('. '))
  }

  // Both run from a tap while the learner is expected to speak
  function skipRetry() {
    if (!retry || isProcessingTurn || isRecording) return
    isProcessingTurn = true
    finishRetry(retry)
  }

  function listenToAnswers() {
    if (!retry || isProcessingTurn || isRecording) return
    isProcessingTurn = true
    playAnswers(retry)
  }

  async function playTTS(text: string) {
    const apiKey = import.meta.env.VITE_GROQ_API_KEY
    if (!apiKey) {
      isProcessingTurn = false
      setStatus('idle')
      return
    }

    try {
      setStatus('speaking')
      usageStore.trackTTS()
      log('info', 'Generating TTS audio...')
      const { audioUrl } = await generateTTS(text)
      log('info', 'TTS audio ready')

      const audio = new Audio(audioUrl)
      audio.playbackRate = $speed
      log('info', 'Playing audio...')

      audio.onended = () => {
        revokeTTSUrl(audioUrl)
        currentAudio = null
        playingMessageId = null
        isPaused = false
        isProcessingTurn = false
        setStatus('idle')
      }

      audio.onerror = () => {
        revokeTTSUrl(audioUrl)
        currentAudio = null
        playingMessageId = null
        isPaused = false
        isProcessingTurn = false
        setStatus('idle')
      }

      currentAudio = audio

      try {
        await audio.play()
      } catch {
        // Autoplay still blocked (unlock didn't stick) → tap-to-play fallback
        log('warn', 'Autoplay blocked, waiting for tap to play')
        audio.onended = null
        audio.onerror = null
        currentAudio = null
        pendingTTS = { text, audioUrl }
        isProcessingTurn = false
        setStatus('idle')
        return
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log('error', `TTS error: ${msg}`)
      if (msg.includes('rate_limit') || msg.includes('429')) {
        const waitMatch = msg.match(/try again in (\d+m)?(\d+s)?/)
        const waitTime = waitMatch ? waitMatch[0].replace('try again in ', '') : 'quota exhausted'
        setError(`Groq TTS limit reached. Try again in ${waitTime}`)
      } else {
        setError(`TTS failed: ${msg}`)
      }
      setStatus('error')
      isProcessingTurn = false
    }
  }

  async function playPendingTTS() {
    if (!pendingTTS || isPlayingTTS) return
    isPlayingTTS = true
    setStatus('speaking')

    currentAudio = new Audio(pendingTTS.audioUrl)
    currentAudio.playbackRate = $speed

    currentAudio.onended = () => {
      revokeTTSUrl(pendingTTS?.audioUrl ?? '')
      pendingTTS = null
      currentAudio = null
      isPlayingTTS = false
      playingMessageId = null
      isPaused = false
      isProcessingTurn = false
      setStatus('idle')
    }

    currentAudio.onerror = () => {
      revokeTTSUrl(pendingTTS?.audioUrl ?? '')
      pendingTTS = null
      currentAudio = null
      isPlayingTTS = false
      playingMessageId = null
      isPaused = false
      isProcessingTurn = false
      setStatus('idle')
    }

    try {
      await currentAudio.play()
    } catch (err) {
      failPlayback(err)
    }
  }

  /** Drops the current audio and releases the mic, whoever started the playback. */
  function stopPlayback() {
    if (currentAudio) {
      currentAudio.onended = null
      currentAudio.onerror = null
      currentAudio.pause()
      currentAudio = null
    }
    playingMessageId = null
    isPlayingTTS = false
    isPaused = false
    isProcessingTurn = false
  }

  function failPlayback(err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    log('error', `Playback error: ${msg}`)
    stopPlayback()
    setError(`Could not play the audio: ${msg}`)
    setStatus('error')
  }

  async function playMessageAudio(msg: Message) {
    stopPlayback()
    setStatus('speaking')
    isPlayingTTS = true
    playingMessageId = msg.id

    try {
      const { audioUrl } = await generateTTS(msg.content)
      if (playingMessageId !== msg.id) return // stopped while the audio was loading

      const audio = new Audio(audioUrl)
      audio.playbackRate = $speed
      const finish = () => {
        revokeTTSUrl(audioUrl)
        stopPlayback()
        setStatus('idle')
      }
      audio.onended = finish
      audio.onerror = finish
      currentAudio = audio

      if (!isPaused) await audio.play()
    } catch (err) {
      if (playingMessageId === msg.id) failPlayback(err)
    }
  }

  function togglePlayPause(msg: Message) {
    // No audio yet: the turn is still being recorded, transcribed or answered
    if (isRecording || (isProcessingTurn && !currentAudio)) return

    if (isPaused && playingMessageId === msg.id) {
      currentAudio?.play()
      isPaused = false
      setStatus('speaking')
    } else if (isPlayingTTS && playingMessageId === msg.id) {
      currentAudio?.pause()
      isPaused = true
      setStatus('idle')
    } else {
      playMessageAudio(msg)
    }
  }

  async function translateMessage(msg: Message) {
    const cached = translations.get(msg.id)
    if (cached) return cached

    translatingMessageId = msg.id
    const apiKey = import.meta.env.VITE_GROQ_API_KEY
    if (!apiKey) {
      translatingMessageId = null
      return null
    }

    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: API_CONFIG.llmModel,
          messages: [
            {
              role: 'system',
              content:
                'You are a translator. Translate the following English text to Spanish. Only respond with the translation, nothing else.',
            },
            { role: 'user', content: msg.content },
          ],
          max_tokens: 500,
        }),
      })

      if (!response.ok) throw new Error('Translation failed')

      const data = await response.json()
      const translation = data.choices[0]?.message?.content?.trim() || ''
      translations.set(msg.id, translation)
      return translation
    } catch (err) {
      log('error', `Translation error: ${err instanceof Error ? err.message : String(err)}`)
      return null
    } finally {
      translatingMessageId = null
    }
  }

  async function toggleTranslation(msg: Message) {
    if (translatedMessageId === msg.id) {
      translatedMessageId = null
    } else {
      const cached = translations.get(msg.id)
      if (cached) {
        translatedMessageId = msg.id
      } else {
        const translation = await translateMessage(msg)
        if (translation) {
          translatedMessageId = msg.id
        }
      }
    }
  }

  async function generateIPA(msg: Message) {
    const cached = ipaCache.get(msg.id)
    if (cached) return cached

    generatingIpaId = msg.id
    const apiKey = import.meta.env.VITE_GROQ_API_KEY
    if (!apiKey) {
      generatingIpaId = null
      return null
    }

    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: API_CONFIG.llmModel,
          messages: [
            {
              role: 'system',
              content:
                'You are a phonetic transcription assistant. Convert the following English text to IPA (International Phonetic Alphabet). Only respond with the IPA transcription, nothing else. Example: "Hello" → /həˈloʊ/',
            },
            { role: 'user', content: msg.content },
          ],
          max_tokens: 500,
        }),
      })

      if (!response.ok) throw new Error('IPA generation failed')

      const data = await response.json()
      const ipa = data.choices[0]?.message?.content?.trim() || ''
      ipaCache.set(msg.id, ipa)
      return ipa
    } catch (err) {
      log('error', `IPA error: ${err instanceof Error ? err.message : String(err)}`)
      return null
    } finally {
      generatingIpaId = null
    }
  }

  async function toggleIPA(msg: Message) {
    if (ipaMessageId === msg.id) {
      ipaMessageId = null
    } else {
      const cached = ipaCache.get(msg.id)
      if (cached) {
        ipaMessageId = msg.id
      } else {
        const ipa = await generateIPA(msg)
        if (ipa) {
          ipaMessageId = msg.id
        }
      }
    }
  }

  function cleanup() {
    sessionActive = false
    if (mediaRecorder) {
      mediaRecorder.onstop = null
      if (mediaRecorder.state !== 'inactive') mediaRecorder.stop()
      mediaRecorder = null
    }
    stopPlayback()
    isRecording = false
    pendingTTS = null
    retry = null
  }

  function endConversation() {
    cleanup()
    appStore.endSession()
  }

  function getStatusText(s: typeof $status) {
    switch (s) {
      case 'listening':
        return 'Recording...'
      case 'processing':
        return 'Thinking...'
      case 'speaking':
        return 'Speaking...'
      case 'error':
        return 'Error'
      default:
        return 'Ready'
    }
  }
</script>

<div class="flex flex-col h-dvh bg-zinc-950 text-zinc-50">
  <!-- Header -->
  <header
    class="flex items-center justify-between p-4 pt-[max(1rem,env(safe-area-inset-top))] border-b border-zinc-900"
  >
    <button
      class="h-9 w-9 inline-flex items-center justify-center rounded-lg bg-zinc-700 hover:bg-zinc-600 text-zinc-300 hover:text-zinc-100 transition-colors"
      onclick={endConversation}
      aria-label="End conversation"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      </svg>
    </button>

    <span class="text-sm font-medium text-zinc-500">{getStatusText($status)}</span>

    {#if isIOS}
      <button
        class="h-9 w-9 inline-flex items-center justify-center rounded-lg bg-zinc-700 hover:bg-zinc-600 text-zinc-300 hover:text-zinc-100 transition-colors"
        onclick={() => (showDebug = !showDebug)}
        aria-label="Toggle debug logs"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M12 12h.01" />
          <path d="M8 4v4" />
          <path d="M16 4v4" />
          <path d="M12 20v-4" />
          <path d="M4 12h.01" />
          <path d="M20 12h.01" />
        </svg>
      </button>
    {:else}
      <div class="w-9"></div>
    {/if}
  </header>

  <!-- Debug panel -->
  {#if isIOS && showDebug}
    <div class="bg-zinc-900 border-b border-zinc-800 p-3 max-h-36 overflow-y-auto">
      <div class="flex justify-between items-center mb-2">
        <span class="text-xs text-zinc-600 uppercase tracking-wider">Logs</span>
        <button class="text-xs text-zinc-500 hover:text-zinc-300" onclick={() => (logs = [])}
          >Clear</button
        >
      </div>
      <div class="space-y-0.5 font-mono text-xs">
        {#each logs as l}
          <div class="flex gap-2">
            <span class="text-zinc-600">{l.time}</span>
            <span
              class={l.level === 'error'
                ? 'text-red-500'
                : l.level === 'warn'
                  ? 'text-yellow-500'
                  : 'text-zinc-400'}>[{l.level}]</span
            >
            <span class="text-zinc-300">{l.msg}</span>
          </div>
        {/each}
        {#if logs.length === 0}
          <div class="text-xs text-zinc-700 italic">No logs yet</div>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Messages -->
  <div class="flex-1 overflow-y-auto p-4 flex flex-col gap-3" bind:this={messagesContainer}>
    {#if conversation.length === 0}
      <div class="flex-1 flex flex-col items-center justify-center text-center p-8">
        <div
          class="w-16 h-16 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center mb-4"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="text-zinc-600"
          >
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" x2="12" y1="19" y2="22" />
          </svg>
        </div>
        <p class="text-zinc-500 text-sm">Tap the microphone to start speaking</p>
      </div>
    {/if}

    {#each conversation as msg, i}
      {@const prevMsg = conversation[i - 1]}
      {@const hasGap = prevMsg && prevMsg.role !== msg.role}
      <div
        class="max-w-[80%] animate-in fade-in-0 slide-in-from-bottom-2 duration-200 {msg.role ===
        'user'
          ? 'self-end'
          : 'self-start'}{hasGap ? ' mt-4' : ''}"
      >
        <div
          class="px-4 py-3 rounded-2xl {msg.role === 'user'
            ? 'bg-zinc-800 text-zinc-100 rounded-br-md'
            : 'bg-zinc-900 border border-zinc-800 text-zinc-100 rounded-bl-md'} relative group"
        >
          <p class="text-sm leading-relaxed whitespace-pre-wrap">
            {#if translatedMessageId === msg.id && translations.get(msg.id)}
              {translations.get(msg.id)}
            {:else}
              {msg.content}
            {/if}
          </p>
          {#if msg.corrections?.length}
            <div class="text-xs mt-2 pt-2 border-t border-zinc-800 space-y-1">
              {#each msg.corrections as correction}
                <p>
                  <span class="text-zinc-500 line-through">{correction.original}</span>
                  <span class="text-zinc-600 mx-1">→</span>
                  <span class="text-emerald-400">{correction.corrected}</span>
                </p>
              {/each}
            </div>
          {/if}
          {#if msg.role === 'assistant' && ipaMessageId === msg.id && ipaCache.get(msg.id)}
            <p class="text-xs text-zinc-400 mt-1 font-mono border-t border-zinc-700/50 pt-1">
              {ipaCache.get(msg.id)}
            </p>
          {/if}
          {#if msg.role === 'user' && msg.transcript && msg.transcript !== msg.content}
            <p class="text-xs text-zinc-500 mt-1 italic border-t border-zinc-700/50 pt-1">
              Whisper heard: "{msg.transcript}"
            </p>
          {/if}
          {#if msg.role === 'assistant'}
            <div class="absolute -bottom-6 left-1 flex items-center gap-1">
              <button
                class="w-8 h-8 rounded-full bg-zinc-700 hover:bg-zinc-600 border border-zinc-600 flex items-center justify-center transition-opacity"
                onclick={() => (isIOS && pendingTTS ? playPendingTTS() : togglePlayPause(msg))}
              >
                {#if isPlayingTTS && playingMessageId === msg.id && !isPaused}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    stroke="none"
                  >
                    <rect x="6" y="4" width="4" height="16" rx="1" />
                    <rect x="14" y="4" width="4" height="16" rx="1" />
                  </svg>
                {:else}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    stroke="none"
                  >
                    <polygon points="5 3 19 12 5 21 5 3" />
                  </svg>
                {/if}
              </button>
              <button
                class="w-8 h-8 rounded-full bg-zinc-700 hover:bg-zinc-600 border border-zinc-600 flex items-center justify-center transition-opacity"
                onclick={() => toggleTranslation(msg)}
              >
                {#if translatingMessageId === msg.id}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    class="animate-spin"
                  >
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                {:else if translatedMessageId === msg.id}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path d="m5 8 6 6" />
                    <path d="m4 14 6-6 2-3" />
                    <path d="M2 5h12" />
                    <path d="M7 2h1" />
                    <path d="m22 22-5-10-5 10" />
                    <path d="M14 18h6" />
                  </svg>
                {:else}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <circle cx="12" cy="12" r="10" />
                    <path
                      d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"
                    />
                    <path d="M2 12h20" />
                  </svg>
                {/if}
              </button>
              <button
                class="w-8 h-8 rounded-full bg-zinc-700 hover:bg-zinc-600 border border-zinc-600 flex items-center justify-center transition-opacity"
                onclick={() => toggleIPA(msg)}
              >
                {#if generatingIpaId === msg.id}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    class="animate-spin"
                  >
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                {:else}
                  <span class="text-xs font-bold text-zinc-200">IPA</span>
                {/if}
              </button>
            </div>
          {/if}
        </div>
      </div>
    {/each}

    {#if retry}
      <RetryCard
        {retry}
        disabled={$status === 'listening' || $status === 'processing' || $status === 'speaking'}
        onListen={listenToAnswers}
        onSkip={skipRetry}
      />
    {/if}
  </div>

  <!-- Error Banner -->
  {#if $status === 'error' && $currentSession}
    <div class="bg-red-500/10 border-t border-red-500/20 px-4 py-3">
      <p class="text-sm text-red-500 text-center">{$error || 'Something went wrong'}</p>
    </div>
  {/if}

  <!-- Mic Button -->
  <footer class="p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] border-t border-zinc-900">
    <div class="flex flex-col items-center gap-3">
      <!-- Status text -->
      <p class="text-xs text-zinc-600">
        {#if $status === 'listening'}
          Recording... tap to stop
        {:else if $status === 'processing'}
          Processing...
        {:else if $status === 'speaking'}
          Playing...
        {:else if retry}
          Tap to say it again
        {:else}
          Tap to speak
        {/if}
      </p>

      <!-- Mic Button -->
      <button
        class="w-20 h-20 rounded-full flex items-center justify-center transition-all duration-200
          {$status === 'listening'
          ? 'bg-red-500 hover:bg-red-600 scale-105'
          : 'bg-zinc-800 hover:bg-zinc-700 border border-zinc-700'}
          {$status === 'processing' || $status === 'speaking'
          ? 'opacity-40 cursor-not-allowed'
          : 'active:scale-95'}"
        onclick={toggleRecording}
        disabled={$status === 'processing' || $status === 'speaking'}
      >
        {#if $status === 'listening'}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <rect x="6" y="6" width="12" height="12" rx="2" />
          </svg>
        {:else}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" x2="12" y1="19" y2="22" />
          </svg>
        {/if}
      </button>

      <!-- Recording indicator -->
      {#if $status === 'listening'}
        <div class="flex gap-1">
          {#each Array(3) as _}
            <div class="w-1 h-4 bg-red-500 rounded-full animate-pulse"></div>
          {/each}
        </div>
      {/if}
    </div>
  </footer>
</div>

<style>
  @keyframes fade-in-0 {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  @keyframes slide-in-from-bottom-2 {
    from {
      transform: translateY(8px);
    }
    to {
      transform: translateY(0);
    }
  }

  .animate-in {
    animation:
      fade-in-0 200ms ease-out,
      slide-in-from-bottom-2 200ms ease-out;
  }
</style>
