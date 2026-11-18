const GLOB_MAGIC = /[*?[\]{}]/;

/**
 * Resolve a glob (or a literal file path) into importable `file://` URLs.
 *
 * Matching follows `Bun.Glob` as-is: no dot files, no dot directories, and Bun's own pattern
 * syntax. A path with no glob metacharacters is handled as a single file because `Bun.Glob`
 * always treats its argument as a pattern.
 */
async function scanGlobFiles(globPath: string): Promise<string[]> {
  if (!globPath.startsWith('!') && !GLOB_MAGIC.test(globPath)) {
    return (await Bun.file(globPath).exists()) ? [Bun.pathToFileURL(globPath).href] : [];
  }

  const files: string[] = [];

  for await (const file of new Bun.Glob(globPath).scan({
    absolute: true,
    followSymlinks: true,
  })) {
    files.push(Bun.pathToFileURL(file).href);
  }

  return files;
}

export default scanGlobFiles;

export { scanGlobFiles };
