const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const dir = process.env.PI_AGENT_DIR || path.join(os.homedir(), '.pi/agent');
const file = process.env.PI_SETTINGS_FILE || path.join(dir, 'settings.json');
const source = JSON.parse(fs.readFileSync(file, 'utf8'));
const backup = {};

// Only copy known preference leaves, never arbitrary extension or provider config.
for (const key of ['defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'theme', 'tuiMode']) {
  if (typeof source[key] === 'string' && /^[\w./:-]+$/.test(source[key])) backup[key] = source[key];
}
for (const key of ['hideThinkingBlock', 'enableInstallTelemetry']) {
  if (typeof source[key] === 'boolean') backup[key] = source[key];
}
for (const [group, fields] of Object.entries({
  compaction: { enabled: 'boolean', reserveTokens: 'number', keepRecentTokens: 'number' },
  terminal: { showTerminalProgress: 'boolean' },
})) {
  for (const [field, type] of Object.entries(fields)) {
    const value = source[group]?.[field];
    if (typeof value === type) (backup[group] ??= {})[field] = value;
  }
}
if (Array.isArray(source.extensions)) {
  const rules = source.extensions.filter(x => typeof x === 'string' && /^-builtin:[\w-]+$/.test(x));
  if (rules.length) backup.extensions = rules;
}
if (!Object.keys(backup).length) throw new Error('No recognized preferences; refusing to overwrite backup');
fs.writeFileSync(path.join(__dirname, 'settings.json'), JSON.stringify(backup, null, 2) + '\n');
