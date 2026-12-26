import { Command } from 'commander';
import pc from 'picocolors';
import { AgentContext } from './agent/context.js';
import { toErrorPayload } from './agent/output.js';
import { ExitCode, RecmpError } from './errors.js';
import { initLogger } from './log.js';

// Commands load on first use: Ink, React and the engine cost about a second
// at start-up when every command is imported up front (Fable audit, 24-12).
// biome-ignore lint/suspicious/noExplicitAny: any function shape.
function lazy<F extends (...a: any[]) => any>(
  load: () => Promise<F>
): (...a: Parameters<F>) => Promise<Awaited<ReturnType<F>>> {
  return async (...a) => (await load())(...a);
}
const runMcpServer = lazy(() =>
  import('./agent/mcp.js').then((m) => m.runMcpServer)
);
const runCalibrate = lazy(() =>
  import('./commands/calibrate.js').then((m) => m.runCalibrate)
);
const runDoctor = lazy(() =>
  import('./commands/doctor.js').then((m) => m.runDoctor)
);
const runEngine = lazy(() =>
  import('./commands/engine.js').then((m) => m.runEngine)
);
const runManifest = lazy(() =>
  import('./commands/manifest.js').then((m) => m.runManifest)
);
const listTemplates = lazy(() =>
  import('./commands/prompt.js').then((m) => m.listTemplates)
);
const runPrompt = lazy(() =>
  import('./commands/prompt.js').then((m) => m.runPrompt)
);
const runRecord = lazy(() =>
  import('./commands/record.js').then((m) => m.runRecord)
);
const runRecover = lazy(() =>
  import('./commands/recover.js').then((m) => m.runRecover)
);
const runServe = lazy(() =>
  import('./commands/serve.js').then((m) => m.runServe)
);
const runSources = lazy(() =>
  import('./commands/sources.js').then((m) => m.runSources)
);
const runTranscribe = lazy(() =>
  import('./commands/transcribe.js').then((m) => m.runTranscribe)
);
const runConfigInit = lazy(() =>
  import('./commands/config.js').then((m) => m.runConfigInit)
);
const runConfigPath = lazy(() =>
  import('./commands/config.js').then((m) => m.runConfigPath)
);
const runConfigSet = lazy(() =>
  import('./commands/config.js').then((m) => m.runConfigSet)
);
const runConfigSetKey = lazy(() =>
  import('./commands/config.js').then((m) => m.runConfigSetKey)
);
const runConfigShow = lazy(() =>
  import('./commands/config.js').then((m) => m.runConfigShow)
);

const VERSION = '2.1.0';

const program = new Command();

// Active agent context for the running command. Built in the preAction hook from the
// resolved global flags (commander merges program-level options via optsWithGlobals()).
let ctx = new AgentContext();

program
  .name('recmp3')
  .description(
    'Record audio, transcribe with AI, output developer-ready prompts.'
  )
  .version(VERSION, '-v, --version')
  .option(
    '--json',
    'Emit a stable machine-readable JSON envelope on stdout',
    false
  )
  .option('-y, --yes', 'Skip all interactive prompts (consent, setup)', false)
  .option('--quiet', 'Suppress progress/diagnostic output on stderr', false)
  .option('--no-color', 'Disable colored output')
  .option('--debug', 'Enable debug output', false)
  .option('--verbose', 'Enable verbose output', false)
  .hook('preAction', (_thisCommand, actionCommand) => {
    const opts = actionCommand.optsWithGlobals();
    initLogger({ debug: opts.debug, verbose: opts.verbose });
    ctx = AgentContext.fromGlobals(opts);
  });

// Default action: recmp3 → record, transcribe live, polish, copy.
program.action(async () => {
  await handleError('record', () => runRecord({ transcribe: true }, ctx));
});

// record command
program
  .command('record')
  .description('Record audio from your microphone')
  .option('-n, --name <name>', 'Output filename stem (e.g. "my-idea")')
  .option('-o, --out <dir>', 'Output directory')
  .option('-t, --transcribe', 'Transcribe while recording (default)')
  .option('--no-transcribe', 'Only record audio')
  .option(
    '--system',
    'Record what the computer is playing (default output monitor)'
  )
  .option('--raw', 'Skip the polish pass (raw transcript as is)')
  .option('--legacy', 'Use the old record-then-transcribe path')
  .option('--mp3', 'Save as MP3 instead of WAV (post-processing)')
  .option(
    '--provider <name>',
    'Override transcription provider (groq, openai, local-whisper)'
  )
  .option('--lang <code>', 'Force language code (e.g. es, en)')
  .option(
    '--source <id>',
    'Audio source id, or "auto" to pick the best physical mic'
  )
  .option(
    '--duration <seconds>',
    'Headless: record for N seconds then stop (no TUI)'
  )
  .option(
    '--no-tui',
    'Force headless capture (record until SIGINT or --duration)'
  )
  .option(
    '--copy',
    'Copy transcript to clipboard (default: on with --transcribe)'
  )
  .option('--no-copy', 'Do not copy transcript to clipboard')
  .option(
    '--print',
    'Print transcript to stdout (default: on with --transcribe)'
  )
  .option('--no-print', 'Do not print transcript to stdout')
  .action(async (opts) => {
    await handleError('record', () => runRecord(opts, ctx));
  });

// transcribe command
program
  .command('transcribe <file>')
  .description(
    'Transcribe an audio file from any directory: a path, a recording name (rec-…), "last", or "-" for stdin'
  )
  .option('--raw', 'Skip the polish pass')
  .option('--legacy', 'Use the old whole-file path')
  .option(
    '--provider <name>',
    'Override provider (groq, openai, local-whisper)'
  )
  .option('--lang <code>', 'Force language code')
  .option('--copy', 'Copy transcript to clipboard (default)')
  .option('--no-copy', 'Do not copy transcript to clipboard')
  .action(async (file, opts) => {
    await handleError('transcribe', () => runTranscribe(file, opts, ctx));
  });

// calibrate command
program
  .command('calibrate')
  .description(
    'Speak for 5 s and set this mic source volume so speech peaks near -6 dBFS (Linux; elsewhere it only reports)'
  )
  .option('--source <id>', 'Source to calibrate (default: the configured one)')
  .option('--seconds <n>', 'How long to listen (2-30)', '5')
  .option('--target <dbfs>', 'Target speech peak in dBFS', '-6')
  .option('--dry-run', 'Measure and show the change without applying it')
  .action(async (opts) => {
    await handleError('calibrate', () => runCalibrate(opts, ctx));
  });

// recover command
program
  .command('recover')
  .description(
    'Transcribe recordings left without a transcript (interrupted sessions), keeping partial text'
  )
  .option('--dry-run', 'List what would be recovered, change nothing')
  .option('--last <n>', 'Only the newest N recordings')
  .option('--dir <path>', 'Recordings directory (default: the configured one)')
  .option('--raw', 'Skip the polish pass')
  .option('--lang <code>', 'Force language code')
  .option('--provider <name>', 'Override provider (groq, openai)')
  .action(async (opts) => {
    await handleError('recover', () => runRecover(opts, ctx));
  });

// sources command
program
  .command('serve')
  .description(
    'Serve local speech recognition (Cohere Transcribe 2) as an OpenAI-compatible API for this machine or your network'
  )
  .option(
    '--host <addr>',
    'Address to bind (default 127.0.0.1; use a private-network IP to share it)'
  )
  .option('--port <n>', 'Port (default 8771)', (v) => Number(v))
  .option('--model <id>', 'Model repo (default the Nano ONNX build)')
  .option('--device <list>', 'Devices to try in order: webgpu,cuda,cpu')
  .option('--dtype <type>', 'q4f16, q4 or fp32 (default by device)')
  .option('--max-queue <n>', 'Requests waiting before 503 (default 16)', (v) =>
    Number(v)
  )
  .option(
    '--token-file <path>',
    'Require this bearer token (clients: recmp3 config set-key server)'
  )
  .option('--max-mb <n>', 'Largest upload in MB (default 200)', (v) =>
    Number(v)
  )
  .option('--idle-exit <min>', 'Quit after this many idle minutes', (v) =>
    Number(v)
  )
  .action(async (opts) => {
    await handleError('serve', () => runServe(opts));
  });

program
  .command('engine <action>')
  .description(
    'Local engine: "install" (once, about 400 MB), "status", or "bench <wav...>"'
  )
  .argument('[files...]', 'WAV files for bench')
  .option('--device <list>', 'Devices to try in order: webgpu,cuda,cpu')
  .option('--lang <code>', 'Language code')
  .action(async (action, files, opts) => {
    await handleError('engine', () => runEngine(action, files, opts));
  });

program
  .command('sources')
  .description('List available audio input sources for your OS')
  .action(async () => {
    await handleError('sources', () => runSources(ctx));
  });

// config commands
const configCmd = program
  .command('config')
  .description('Manage recmp3 configuration');

configCmd
  .command('init')
  .description(
    'First-time setup (interactive, or flag-driven when non-interactive)'
  )
  .option('--provider <name>', 'Provider (groq, openai, local-whisper)')
  .option('--lang <code>', 'Default language code')
  .option('--outdir <dir>', 'Recordings output directory')
  .option('--key <value>', 'API key to store in the OS keychain')
  .action(async (opts) => {
    await handleError('config init', () => runConfigInit(opts, ctx));
  });

configCmd
  .command('show')
  .description('Show resolved configuration (API keys redacted)')
  .action(async () => {
    await handleError('config show', () => runConfigShow(ctx));
  });

configCmd
  .command('path')
  .description('Print path to config file')
  .action(async () => {
    await handleError('config path', () => runConfigPath(ctx));
  });

configCmd
  .command('set <key> <value>')
  .description('Set a config value (e.g. provider.default groq)')
  .action(async (key, value) => {
    await handleError('config set', () => runConfigSet(key, value, ctx));
  });

configCmd
  .command('set-key <provider>')
  .description(
    'Store an API key in the OS keychain (value from --key, stdin, or env)'
  )
  .option(
    '--key <value>',
    'API key value (otherwise read from stdin or *_API_KEY env)'
  )
  .action(async (provider, opts) => {
    await handleError('config set-key', () =>
      runConfigSetKey(provider, opts, ctx)
    );
  });

// doctor command
program
  .command('doctor')
  .description('Run preflight checks to verify your setup')
  .option('--no-mic', 'Skip the 3 s microphone check')
  .action(async (opts) => {
    await handleError('doctor', () => runDoctor(ctx, { mic: opts.mic }));
  });

// prompt command
program
  .command('prompt <file>')
  .description(
    'Wrap a transcript file in a prompt template ("-" reads from stdin)'
  )
  .option(
    '-t, --template <name>',
    'Template name (claude-code, prd, bug, todo, meeting-notes, commit-message, raw)',
    'claude-code'
  )
  .option('--copy', 'Copy output to clipboard')
  .option('--out <file>', 'Write output to a file')
  .option('--list-templates', 'List available templates')
  .action(async (file, opts) => {
    if (opts.listTemplates) {
      await listTemplates();
      return;
    }
    await handleError('prompt', () => runPrompt(file, opts, ctx));
  });

// manifest command — discoverable command/tool surface
program
  .command('manifest')
  .description('Print the command/tool manifest (use --json for machine form)')
  .action(async () => {
    await handleError('manifest', () => runManifest(ctx));
  });

// mcp command — stdio MCP server
program
  .command('mcp')
  .description('Start the Model Context Protocol server over stdio')
  .action(async () => {
    await runMcpServer();
  });

// Global error handler
async function handleError(
  command: string,
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
  } catch (err: unknown) {
    const payload = toErrorPayload(err);
    ctx.fail(err, command);
    if (process.env.RECMP3_DEBUG && err instanceof Error) {
      process.stderr.write(`${err.stack ?? ''}\n`);
    }
    process.exit(payload.exitCode);
  }
}

program.parseAsync(process.argv).catch((err) => {
  const payload = toErrorPayload(err);
  process.stderr.write(`${pc.red('✗')} ${payload.message}\n`);
  process.exit(err instanceof RecmpError ? err.exitCode : ExitCode.UNKNOWN);
});
