import { Command } from 'commander';
import { log } from '../logger';
import { listProviderStatus } from '../core/providerStatus';
import { isProviderId, providerFamily, runnerDefaultsFromConfig } from '../core/runnerDefaults';
import { loadUserConfig, updateUserConfig, userConfigPath } from '../core/userConfig';
import { PROVIDERS } from '../providers';

// ---------------------------------------------------------------------------
// `autodev providers [--json]` — the real provider list (PROVIDERS) with
// install / sign-in status on this machine + the user's default runner/model.
// The desktop app's "Default runner & model" picker consumes `--json`.
//
// `autodev defaults [--provider <id>] [--model <id>] [--clear]` — show or set the
// global default runner + model in ~/.autodev/config.json (the same keys the app
// writes), so a terminal `autodev start` / `autodev office` behaves like the app.
// ---------------------------------------------------------------------------

function defaultsJson(): { provider: string | null; models: Record<string, string> } {
  const d = runnerDefaultsFromConfig(loadUserConfig());
  return { provider: d.provider ?? null, models: d.models };
}

export function providersCommand(program: Command): void {
  program
    .command('providers')
    .description('List every runner/provider with install + sign-in status on this machine, plus your defaults')
    .option('--json', 'Output JSON (the shape the desktop app consumes)')
    .option('--all', 'Include internal test runners (dummy)')
    .action((opts: { json?: boolean; all?: boolean }) => {
      const rows = listProviderStatus().filter((p) => opts.all || opts.json || !p.internal);
      if (opts.json) {
        process.stdout.write(JSON.stringify({ providers: rows, defaults: defaultsJson() }, null, 2) + '\n');
        return;
      }
      const def = defaultsJson();
      log.section('🧩  Runners');
      for (const p of rows) {
        const inst = p.installed ? 'installed' : 'NOT INSTALLED';
        const auth = p.auth === 'signed-in' ? 'signed in' : p.auth === 'signed-out' ? 'NOT SIGNED IN' : 'sign-in unknown';
        const mark = def.provider === p.id ? ' ★ default' : '';
        log.plain(`  ${p.id.padEnd(14)} ${p.label.padEnd(14)} ${inst.padEnd(14)} ${auth}${mark}`);
        if (p.binPath) { log.gray(`  ${''.padEnd(14)} ${p.binPath}`); }
        if (p.hint) { log.gray(`  ${''.padEnd(14)} → ${p.hint}`); }
      }
      log.plain('');
      log.gray(`  Default runner: ${def.provider ?? '(none — each command uses its built-in default)'}`);
      const fams = Object.entries(def.models);
      log.gray(`  Default models: ${fams.length ? fams.map(([f, m]) => `${f}=${m}`).join(', ') : '(runner defaults)'}`);
    });

  program
    .command('defaults')
    .description('Show or set the global default runner + model used when an agent has none of its own')
    .option('-p, --provider <id>', `Default runner (${Object.keys(PROVIDERS).filter((p) => p !== 'dummy').join(' | ')}); "" clears`)
    .option('-m, --model <id>', 'Default model for that runner\'s family ("" = the runner\'s own default)')
    .option('--clear', 'Remove the default runner and all default models')
    .option('--json', 'Print the resulting defaults as JSON')
    .action((opts: { provider?: string; model?: string; clear?: boolean; json?: boolean }) => {
      const cur = loadUserConfig();
      let changed = false;
      if (opts.clear) {
        if (!updateUserConfig({ defaultProvider: undefined, defaultModel: undefined, defaultModels: undefined })) {
          log.error(`Could not update ${userConfigPath()} (unreadable JSON?) — fix or remove it first.`);
          process.exit(1);
        }
        changed = true;
      } else if (opts.provider !== undefined || opts.model !== undefined) {
        const patch: Record<string, unknown> = {};
        let provider = cur.defaultProvider;
        if (opts.provider !== undefined) {
          const p = opts.provider.trim();
          if (p && !isProviderId(p)) {
            log.error(`Unknown provider "${p}". Valid: ${Object.keys(PROVIDERS).join(', ')}`);
            process.exit(1);
          }
          patch.defaultProvider = p || undefined;
          provider = p || undefined;
        }
        if (opts.model !== undefined) {
          const fam = providerFamily(provider);
          if (!fam) {
            log.error('Set a default runner first (--provider) — a model belongs to a runner.');
            process.exit(1);
          }
          const models = { ...(cur.defaultModels ?? {}) };
          if (opts.model.trim()) { models[fam] = opts.model.trim(); } else { delete models[fam]; }
          patch.defaultModels = models;
          patch.defaultModel = undefined; // the per-family map is canonical once written
        }
        if (!updateUserConfig(patch)) {
          log.error(`Could not update ${userConfigPath()} (unreadable JSON?) — fix or remove it first.`);
          process.exit(1);
        }
        changed = true;
      }
      const d = defaultsJson();
      if (opts.json) { process.stdout.write(JSON.stringify(d, null, 2) + '\n'); return; }
      if (changed) { log.success('Defaults saved.'); }
      log.info(`Default runner : ${d.provider ?? '(none — built-in default)'}`);
      const fam = providerFamily(d.provider);
      log.info(`Default model  : ${(fam && d.models[fam]) || '(runner default)'}`);
      const others = Object.entries(d.models).filter(([f]) => f !== fam);
      if (others.length) { log.gray(`  Other runner families: ${others.map(([f, m]) => `${f}=${m}`).join(', ')}`); }
      log.gray(`  Used for new agents and offices unless an agent has its own runner. File: ${userConfigPath()}`);
    });
}
