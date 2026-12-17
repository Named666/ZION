const blockSize = 512;
const encoder = new TextEncoder();

function writeOctal(header, offset, width, number) {
  header.set(encoder.encode(number.toString(8).padStart(width - 1, '0')), offset);
}

function fileHeader(path, size) {
  const header = new Uint8Array(blockSize);
  let name = encoder.encode(path);
  if (name.length > 100) {
    const segments = path.split('/');
    for (let i = segments.length - 1; i > 0; i--) {
      const prefix = encoder.encode(segments.slice(0, i).join('/'));
      const suffix = encoder.encode(segments.slice(i).join('/'));
      if (prefix.length > 155 || suffix.length > 100) continue;
      header.set(prefix, 345);
      name = suffix;
      break;
    }
  }
  if (name.length > 100) throw new Error(`Path is too long for a folder archive: ${path}`);
  if (size > 0o77777777777) throw new Error(`File is too large for a folder archive: ${path}`);

  header.set(name);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(32, 148, 156);
  header[156] = 48; // Regular file.
  header.set(encoder.encode('ustar\x0000'), 257);
  writeOctal(header, 148, 7, header.reduce((sum, byte) => sum + byte, 0));
  return header;
}

/** Package selected files and their relative paths as a deterministic USTAR blob. */
export function createFolderBlob(files) {
  const entries = Array.from(files, file => ({ file, path: file.webkitRelativePath || file.name }));
  if (!entries.length) throw new Error('The folder contains no files.');
  const paths = new Set();
  for (const { path } of entries) {
    if (!path || /[\\:\x00-\x1f\x7f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`Invalid folder path: ${path}`);
    }
    if (paths.has(path)) throw new Error(`Duplicate folder path: ${path}`);
    paths.add(path);
  }
  entries.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
  const parts = [];
  for (const { file, path } of entries) {
    for (let index = path.indexOf('/'); index !== -1; index = path.indexOf('/', index + 1)) {
      if (paths.has(path.slice(0, index))) throw new Error(`Conflicting folder path: ${path}`);
    }
    parts.push(fileHeader(path, file.size), file);
    const padding = (blockSize - file.size % blockSize) % blockSize;
    if (padding) parts.push(new Uint8Array(padding));
  }
  parts.push(new Uint8Array(blockSize * 2));
  return new Blob(parts, { type: 'application/octet-stream' });
}
