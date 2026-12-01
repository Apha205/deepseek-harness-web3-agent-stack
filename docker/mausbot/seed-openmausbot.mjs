#!/usr/bin/env node
/** Entry point for seed-openmausbot-core.mjs — run by entrypoint.sh, never imported. */
import { seedOpenMausBotConfig, writeModelEnv } from './seed-openmausbot-core.mjs';

const mode = process.argv[2];
if (mode === '--write-model-env') {
  const target = process.argv[3] || '/data/keys/model.env';
  writeModelEnv(target, process.env);
} else {
  const dataDir = mode || process.env.OMB_DATA_DIR || '/data/openmausbot';
  const res = seedOpenMausBotConfig(dataDir, process.env);
  console.log(JSON.stringify(res));
}
