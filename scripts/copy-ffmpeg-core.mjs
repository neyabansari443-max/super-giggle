import fs from 'node:fs/promises';
import path from 'node:path';

const projectRoot = process.cwd();

const targets = [
  {
    pkg: '@ffmpeg/core',
    outDir: path.join(projectRoot, 'public', 'ffmpeg', 'core'),
  },
  {
    pkg: '@ffmpeg/core-mt',
    outDir: path.join(projectRoot, 'public', 'ffmpeg', 'core-mt'),
  },
];

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function copyFileIfExists(src, dest) {
  if (!(await exists(src))) return false;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
  return true;
}

async function copyCoreAssets({ pkg, outDir }) {
  const base = path.join(projectRoot, 'node_modules', pkg, 'dist');
  const candidates = [
    // Common layouts seen across @ffmpeg/core versions
    path.join(base, 'umd'),
    path.join(base, 'umd', 'ffmpeg-core'),
    base,
  ];

  const files = ['ffmpeg-core.js', 'ffmpeg-core.wasm', 'ffmpeg-core.worker.js'];

  let copiedAny = false;
  for (const dir of candidates) {
    for (const f of files) {
      const ok = await copyFileIfExists(path.join(dir, f), path.join(outDir, f));
      copiedAny ||= ok;
    }
    if (copiedAny) break;
  }

  if (!copiedAny) {
    throw new Error(
      `Could not find FFmpeg core assets for ${pkg}. Looked under: ${candidates.join(', ')}`
    );
  }
}

await Promise.all(targets.map(copyCoreAssets));

console.log('Copied FFmpeg core assets to public/ffmpeg/.');
