import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  EditBuffer,
  lineOf,
  wordCorrections,
  wrapWithOffsets,
} from '../live/edit-buffer.js';
import { joinText } from '../live/engine.js';
import type { LiveSession, SessionResult } from '../live/session.js';
import { learnCorrections } from '../live/vocabulary.js';

type Phase =
  | 'recording'
  | 'paused'
  | 'finishing'
  | 'polishing'
  | 'done'
  | 'cancelled'
  | 'error';

export interface LiveRecorderInfo {
  sourceLabel: string;
  mode: 'mic' | 'system';
  model: string;
  language?: string;
  polish: boolean;
  /** Whether the caller will copy the final text to the clipboard. */
  willCopy?: boolean;
  onPolish?: (raw: string) => Promise<string>;
  /** Called with the text before polishing, so it can be pasted at once. */
  onEarlyText?: (text: string) => void;
}

export interface LiveRecorderOutcome {
  cancelled: boolean;
  result?: SessionResult;
  finalText?: string;
  polished?: boolean;
  error?: string;
}

const BARS = ' ▁▂▃▄▅▆▇█';
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function fmtTime(sec: number): string {
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function bar(db: number): string {
  const x = Math.max(0, Math.min(1, (db + 60) / 60));
  return BARS[Math.round(x * (BARS.length - 1))];
}

/** Real terminal width: some pseudo-terminals report 0 or nothing. */
export function termColumns(stdout?: { columns?: number }): number {
  const c =
    stdout?.columns ||
    process.stdout.columns ||
    Number(process.env.COLUMNS) ||
    80;
  return c > 0 ? c : 80;
}

/** "faster-whisper-large-v3" -> "large-v3". */
export function shortModel(model: string): string {
  const m = model.match(
    /(large-v\d+(?:-turbo)?|turbo|medium|small|base|tiny)(?:\.\w+)?$/i
  );
  return m ? m[1] : model.replace(/^.*\//, '');
}

/** Wrap text to width and keep the last n lines. */
function tailLines(text: string, width: number, n: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (`${line} ${word}`.trim().length > width) {
      if (line) lines.push(line);
      line = word.length > width ? word.slice(0, width) : word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.slice(-n);
}

const LiveRecorder: React.FC<{
  session: LiveSession;
  info: LiveRecorderInfo;
  onDone: (o: LiveRecorderOutcome) => void;
}> = ({ session, info, onDone }) => {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [phase, setPhase] = useState<Phase>('recording');
  const [, setTick] = useState(0);
  const [termCols, setTermCols] = useState(() => termColumns(stdout));
  const [summary, setSummary] = useState('');
  const busy = useRef(false);
  const tickRef = useRef(0);
  const buf = useRef(new EditBuffer()).current;
  const [editing, setEditing] = useState(false);
  const editWidth = useRef(76);

  // One redraw clock (~20 fps) instead of re-rendering on every audio frame.
  useEffect(() => {
    const t = setInterval(() => {
      tickRef.current++;
      setTick(tickRef.current);
    }, 50);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const onResize = () => setTermCols(termColumns(stdout));
    stdout?.on('resize', onResize);
    return () => {
      stdout?.off('resize', onResize);
    };
  }, [stdout]);

  const finish = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setPhase('finishing');
    try {
      const result = await session.finish();
      let finalText = result.text;
      let learned: string[] = [];
      if (buf.active) {
        setEditing(false);
        finalText = buf.text(result.segments);
        try {
          learned = learnCorrections(wordCorrections(result.text, finalText));
        } catch {
          // learning is a bonus; never block the transcript
        }
      }
      const edited = buf.active && finalText !== result.text;
      let polished = false;
      if (info.polish && info.onPolish && finalText) {
        // The polish takes 0.3-0.4 s (24-12): the plain text goes out first
        // and the polished one replaces it.
        info.onEarlyText?.(finalText);
        setPhase('polishing');
        try {
          const p = await info.onPolish(finalText);
          polished = p !== finalText;
          finalText = p;
        } catch {
          // keep raw
        }
      }
      setSummary(
        `${fmtTime(result.durationSec)} de audio · ${result.segments.length} frases · texto ${((Date.now() - stopAt.current) / 1000).toFixed(1)} s después de guardar${edited ? ' · editado' : ''}${polished ? ' · pulido' : ''}${learned.length ? ` · aprendí ${learned.length} ${learned.length === 1 ? 'palabra' : 'palabras'}` : ''}`
      );
      setPhase(result.errors && !finalText ? 'error' : 'done');
      onDone({
        cancelled: false,
        result,
        finalText,
        polished,
        error: result.errors,
      });
    } catch (err) {
      setPhase('error');
      setSummary(err instanceof Error ? err.message : String(err));
      onDone({
        cancelled: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    setTimeout(() => exit(), 500);
  }, [session, info, onDone, exit, buf]);

  const stopAt = useRef(0);

  const cancel = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    await session.cancel();
    setPhase('cancelled');
    onDone({ cancelled: true });
    setTimeout(() => exit(), 200);
  }, [session, onDone, exit]);

  const live0 = phase === 'recording' || phase === 'paused';

  useInput((input, key) => {
    if (editing) {
      if (key.ctrl && input === 'c') {
        void cancel();
        return;
      }
      if (key.escape || key.tab) {
        setEditing(false);
        return;
      }
      if (key.return) {
        if (live0) {
          stopAt.current = Date.now();
          void finish();
        }
        return;
      }
      buf.absorb(session.transcriber.segments());
      if (key.leftArrow) key.ctrl || key.meta ? buf.wordLeft() : buf.left();
      else if (key.rightArrow)
        key.ctrl || key.meta ? buf.wordRight() : buf.right();
      else if (key.upArrow || key.downArrow) {
        const lines = wrapWithOffsets(buf.value, editWidth.current);
        const li = lineOf(lines, buf.cursor);
        const col = buf.cursor - lines[li].start;
        const to = lines[li + (key.upArrow ? -1 : 1)];
        if (to) buf.moveTo(to.start + Math.min(col, to.text.length));
      }
      // Most terminals send Backspace as DEL, which ink reports as `delete`.
      else if (key.backspace || key.delete)
        key.ctrl || key.meta ? buf.backspaceWord() : buf.backspace();
      else if (key.ctrl && input === 'w') buf.backspaceWord();
      else if (key.ctrl && input === 'a') buf.home();
      else if (key.ctrl && input === 'e') buf.end();
      else if (input && !key.ctrl && !key.meta) buf.insert(input);
      setTick((t) => t + 1);
      return;
    }
    if ((input === 'e' || key.tab) && live0) {
      buf.begin(session.transcriber.segments());
      setEditing(true);
      return;
    }
    if ((key.ctrl && input === 'c') || key.escape || input === 'c') {
      void cancel();
      return;
    }
    if (input === ' ' || input === 'p') {
      if (phase === 'recording') {
        session.pause();
        setPhase('paused');
      } else if (phase === 'paused') {
        session.resume();
        setPhase('recording');
      }
      return;
    }
    if (key.return || input === 's') {
      if (phase === 'recording' || phase === 'paused') {
        stopAt.current = Date.now();
        void finish();
      }
    }
  });

  const cols = Math.max(20, Math.min(100, termCols - 1));
  const inner = cols - 4;
  const narrow = inner < 64;
  const tr = session.transcriber;
  const threshold = session.segmenter.threshold;

  // Waveform: one bar per 30 ms frame, newest on the right.
  const lv = session.levels.slice(-inner);
  const vf = session.voiced.slice(-inner);
  const pad = inner - lv.length;
  const speechBars: React.ReactNode[] = [];
  let run = '';
  let runSpeech: boolean | null = null;
  const flush = (k: number) => {
    if (!run) return;
    speechBars.push(
      <Text
        key={k}
        color={runSpeech ? (phase === 'paused' ? 'yellow' : 'red') : 'gray'}
        dimColor={!runSpeech}
      >
        {run}
      </Text>
    );
    run = '';
  };
  lv.forEach((db, i) => {
    const sp = vf[i] ?? db > threshold;
    if (runSpeech !== null && sp !== runSpeech) flush(i);
    runSpeech = sp;
    run += bar(db);
  });
  flush(lv.length);

  // Level meter.
  const last = session.levels.slice(-3);
  const cur = last.length ? Math.max(...last) : -100;
  const meterW = Math.max(10, inner - 22);
  const fill = Math.round(Math.max(0, Math.min(1, (cur + 60) / 60)) * meterW);
  const peakPos = Math.round(
    Math.max(0, Math.min(1, (session.peakDb + 60) / 60)) * meterW
  );
  let meter = '';
  for (let i = 0; i < meterW; i++)
    meter += i < fill ? '━' : i === peakPos ? '┃' : '─';

  const live = phase === 'recording' || phase === 'paused';
  const silent = live && phase === 'recording' && session.silentForSec > 4;
  // 0.5 % of samples at full scale is audible distortion and costs accuracy.
  const clipping = session.clipRatio > 0.005;

  editWidth.current = inner;
  if (buf.active) buf.absorb(tr.segments());
  const committed = buf.active
    ? joinText([buf.value, buf.tail(tr.segments())])
    : tr.committedText();
  const partial = live ? tr.partial : '';
  const textLines = tailLines(
    `${committed}${partial ? ` ${partial}` : ''}`,
    inner,
    7
  );
  const committedWords = committed.split(/\s+/).filter(Boolean).length;
  // Words scrolled out of view above the visible lines.
  const allWords = `${committed}${partial ? ` ${partial}` : ''}`
    .split(/\s+/)
    .filter(Boolean).length;
  const shownWords = textLines.join(' ').split(' ').filter(Boolean).length;
  const hiddenWords = allWords - shownWords;
  let wordsSeen = 0;

  const hasText = committed.trim().length > 0;
  const badge: Record<Phase, [string, string]> = {
    recording: ['● GRABANDO', 'red'],
    paused: ['‖ EN PAUSA', 'yellow'],
    finishing: [`${SPIN[tickRef.current % SPIN.length]} TERMINANDO`, 'cyan'],
    polishing: [`${SPIN[tickRef.current % SPIN.length]} PULIENDO`, 'cyan'],
    done: !hasText
      ? ['sin voz detectada', 'yellow']
      : info.willCopy
        ? ['✓ COPIADO', 'green']
        : ['✓ LISTO', 'green'],
    cancelled: ['✗ CANCELADO', 'gray'],
    error: ['✗ ERROR', 'red'],
  };
  const [label, color] = badge[phase];
  const blink = Math.floor(tickRef.current / 10) % 2 === 0;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={live ? (phase === 'paused' ? 'yellow' : 'red') : 'gray'}
      paddingX={1}
      width={cols}
    >
      {(() => {
        const meta = `${info.mode === 'system' ? 'audio del sistema' : 'micrófono'} · ${
          tr.language ?? info.language ?? 'auto'
        } · ${narrow ? shortModel(info.model) : info.model}`;
        const head = (
          <Text>
            <Text bold color={color}>
              {label}
            </Text>
            <Text bold> {fmtTime(session.elapsedSec)}</Text>
          </Text>
        );
        return narrow ? (
          <Box flexDirection="column">
            {head}
            <Text color="gray" wrap="truncate">
              {meta}
            </Text>
          </Box>
        ) : (
          <Box justifyContent="space-between">
            {head}
            <Text color="gray">{meta}</Text>
          </Box>
        );
      })()}

      <Box marginTop={1}>
        <Text color="gray" dimColor>
          {'▁'.repeat(Math.max(0, pad))}
        </Text>
        {speechBars}
      </Box>
      <Box>
        <Text
          color={
            clipping ? 'red' : session.segmenter.speaking ? 'green' : 'gray'
          }
        >
          {meter}
        </Text>
        <Text color="gray">
          {' '}
          {cur <= -99 ? '  -∞' : cur.toFixed(0).padStart(4)} dB
        </Text>
        {silent ? (
          <Text color="yellow"> sin audio</Text>
        ) : clipping ? (
          <Text color="red"> satura</Text>
        ) : null}
      </Box>

      <Box flexDirection="column" marginTop={1} minHeight={3}>
        {editing && live ? (
          (() => {
            const lines = wrapWithOffsets(buf.value, inner);
            const cl = lineOf(lines, buf.cursor);
            const first = Math.max(0, Math.min(cl - 3, lines.length - 7));
            const shown = lines.slice(first, first + 7);
            const waiting = joinText([buf.tail(tr.segments()), tr.partial]);
            const atEnd = first + shown.length >= lines.length;
            return (
              <>
                {shown.map((ln, k) => {
                  const idx = first + k;
                  if (idx !== cl)
                    return (
                      <Text key={idx} wrap="truncate">
                        {ln.text}
                      </Text>
                    );
                  const c = buf.cursor - ln.start;
                  const at = ln.text[c] ?? ' ';
                  return (
                    <Text key={idx} wrap="truncate">
                      {ln.text.slice(0, c)}
                      <Text inverse color="cyan">
                        {at}
                      </Text>
                      {ln.text.slice(c + 1)}
                    </Text>
                  );
                })}
                {atEnd && waiting ? (
                  <Text color="gray" italic wrap="truncate">
                    {waiting}
                  </Text>
                ) : null}
              </>
            );
          })()
        ) : textLines.length === 0 ? (
          <Text color="gray" dimColor>
            {live ? 'Habla; el texto aparece aquí mientras grabas.' : ''}
          </Text>
        ) : (
          textLines.map((l, i) => {
            // Words past the committed count are the live partial: dim italic.
            const words = l.split(' ');
            const startIdx = wordsSeen;
            wordsSeen += words.length;
            const cut = Math.max(0, committedWords - hiddenWords - startIdx);
            const solid = words.slice(0, cut).join(' ');
            const soft = words.slice(cut).join(' ');
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: wrapped lines are positional and have no identity
              <Text key={i} wrap="truncate">
                <Text>{solid}</Text>
                {soft ? (
                  <Text color="gray" italic>
                    {solid ? ' ' : ''}
                    {soft}
                  </Text>
                ) : null}
                {i === textLines.length - 1 &&
                live &&
                phase === 'recording' &&
                blink ? (
                  <Text color="red">▍</Text>
                ) : null}
              </Text>
            );
          })
        )}
      </Box>

      {summary ? (
        <Box marginTop={1}>
          <Text color={phase === 'error' ? 'red' : 'gray'}>{summary}</Text>
        </Box>
      ) : null}

      <Box marginTop={1} justifyContent="space-between">
        <Text color="gray">
          {live
            ? editing
              ? narrow
                ? '[esc] listo   [enter] guardar'
                : '✎ editando · [←→↑↓] mover   [esc] listo   [enter] guardar'
              : narrow
                ? '[e] editar   [enter] guardar   [esc] cancelar'
                : `[e] editar   [espacio] ${phase === 'paused' ? 'seguir' : 'pausa'}   [enter] guardar   [esc] cancelar`
            : ''}
        </Text>
        <Text color="cyan">
          {tr.pending > 0
            ? `${SPIN[tickRef.current % SPIN.length]} ${tr.pending} en cola`
            : tr.segmentCount
              ? `${tr.segmentCount} frases`
              : ''}
        </Text>
      </Box>
    </Box>
  );
};

export function runLiveRecorderTUI(
  session: LiveSession,
  info: LiveRecorderInfo
): Promise<LiveRecorderOutcome> {
  return new Promise((resolve) => {
    let outcome: LiveRecorderOutcome = { cancelled: true };
    const { waitUntilExit } = render(
      <LiveRecorder
        session={session}
        info={info}
        onDone={(o) => {
          outcome = o;
        }}
      />,
      { exitOnCtrlC: false }
    );
    waitUntilExit().then(() => resolve(outcome));
  });
}
