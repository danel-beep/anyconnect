/**
 * Supply-chain rules for the build (docs/ARCHITECTURE.md, "Цепочка поставки"): what the image is
 * built from, what npm installs and what the CI workflows may do. Each rule is checked on the files
 * themselves, so a change that loosens one fails here with the reason, not in production.
 * zizmor (the Security workflow) audits the workflows more deeply; these are the rules this
 * project has decided on.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

/**
 * Packages allowed to declare an install script. npm never runs it (`ignore-scripts`, see
 * .npmrc), so each one must work without it: esbuild finds its binary through its optional
 * platform package, fsevents ships a prebuilt binary (macOS only).
 */
const INSTALL_SCRIPTS_OK = new Set(['esbuild', 'fsevents']);

/** Container registries whose images a workflow script may run. */
const REGISTRIES = ['ghcr.io', 'docker.io', 'quay.io', 'mcr.microsoft.com', 'public.ecr.aws'];

describe('npm dependencies', () => {
  const lock = JSON.parse(read('package-lock.json')) as {
    lockfileVersion: number;
    packages: Record<
      string,
      {
        resolved?: string;
        integrity?: string;
        link?: boolean;
        inBundle?: boolean;
        hasInstallScript?: boolean;
      }
    >;
  };
  const installed = Object.entries(lock.packages).filter(([path]) => path !== '');

  it('come only from the npm registry, each with a sha512 checksum', () => {
    expect(lock.lockfileVersion).toBe(3);
    const bad = installed
      .filter(([, entry]) => !entry.inBundle)
      .filter(
        ([, entry]) =>
          entry.link ||
          !entry.resolved?.startsWith('https://registry.npmjs.org/') ||
          !entry.integrity?.startsWith('sha512-'),
      )
      .map(([path, entry]) => `${path}: ${entry.resolved ?? (entry.link ? 'link' : 'no resolved')}`);
    expect(bad, 'every package from https://registry.npmjs.org/ with an integrity hash').toEqual([]);
  });

  it('are declared by version, never by a git, URL or file address', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;
    const specs: [string, string][] = [];
    const collect = (prefix: string, value: unknown) => {
      if (typeof value === 'string') specs.push([prefix, value]);
      else if (value && typeof value === 'object')
        for (const [key, inner] of Object.entries(value)) collect(`${prefix} › ${key}`, inner);
    };
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'overrides']) {
      collect(field, pkg[field]);
    }
    expect(specs.length).toBeGreaterThan(10);
    // `$name` in overrides refers to the version of a direct dependency.
    const bad = specs.filter(([, spec]) => !spec.startsWith('$') && /[:/]/.test(spec));
    expect(bad).toEqual([]);
  });

  it('never run install scripts, and a new package with one is noticed', () => {
    expect(read('.npmrc')).toMatch(/^ignore-scripts=true$/m);
    const withScripts = installed
      .filter(([, entry]) => entry.hasInstallScript)
      .map(([path]) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length))
      .filter((name) => !INSTALL_SCRIPTS_OK.has(name));
    expect(
      withScripts,
      'a new package declares an install script: check that it works without it (CI installs with --ignore-scripts), then add it to INSTALL_SCRIPTS_OK',
    ).toEqual([]);
  });
});

describe('Docker image', () => {
  // Instructions only: comments may name what the file deliberately avoids.
  const dockerfile = read('Dockerfile')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));

  it('builds from base images pinned by digest', () => {
    const froms = dockerfile.split('\n').filter((line) => /^FROM\s/i.test(line));
    expect(froms.length).toBeGreaterThan(1);
    for (const from of froms) expect(from).toMatch(/@sha256:[0-9a-f]{64}\b/);
  });

  it('installs packages without their scripts and downloads nothing by hand', () => {
    for (const install of dockerfile.match(/npm (ci|install|prune)[^\n]*/g) ?? []) {
      expect(install).toContain('--ignore-scripts');
    }
    expect(dockerfile).not.toMatch(/\b(curl|wget)\b/);
    expect(dockerfile).not.toMatch(/^ADD\s+https?:/im);
  });

  it('takes no secrets as build arguments or baked-in variables', () => {
    expect(dockerfile).not.toMatch(/^(ARG|ENV)\s+\w*(SECRET|TOKEN|PASSWORD|_KEY|DSN|DATABASE_URL)\w*/im);
  });

  it('runs as an unprivileged user that cannot change the app or install code', () => {
    const user = runtime.match(/^USER\s+(\S+)/m)?.[1];
    expect(user).toBeDefined();
    expect(['root', '0']).not.toContain(user);
    // The app's files stay owned by root (read-only for the `node` user).
    expect(runtime).not.toMatch(/^COPY\s+[^\n]*--chown/m);
    expect(runtime).toMatch(/rm -rf [^\n]*\/usr\/local\/lib\/node_modules\/npm/);
  });

  it('keeps local and secret files out of the build context', () => {
    const ignored = read('.dockerignore').split('\n');
    for (const entry of ['.env', '.env.*', '.git', 'node_modules', '*.pem', '*.key', '.npmrc']) {
      expect(ignored).toContain(entry);
    }
  });
});

describe('GitHub Actions workflows', () => {
  const dir = join(root, '.github/workflows');
  const workflows = readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
  const lines = (text: string) => text.split('\n');
  const indent = (line: string) => line.length - line.trimStart().length;

  /** Column of the key on a line (`- uses:` counts from `uses`). */
  const keyIndent = (line: string) => indent(line) + (line.trimStart().startsWith('- ') ? 2 : 0);

  /** The non-blank lines nested under the key on line `index` (a job's body, a `run: |` script). */
  function children(all: string[], index: number): string[] {
    const own = keyIndent(all[index]!);
    const out: string[] = [];
    for (const line of all.slice(index + 1)) {
      if (line.trim() === '') continue;
      if (indent(line) <= own) break;
      out.push(line);
    }
    return out;
  }

  /** All lines of the step (list item) that contains line `index`. */
  function step(all: string[], index: number): string[] {
    let start = index;
    while (start > 0 && !all[start]!.trimStart().startsWith('- ')) start--;
    const dash = indent(all[start]!);
    const out = [all[start]!];
    for (const line of all.slice(start + 1)) {
      if (line.trim() === '') continue;
      if (indent(line) <= dash) break;
      out.push(line);
    }
    return out;
  }

  it('exist', () => {
    expect(workflows.map((w) => w.name)).toContain('ci.yml');
  });

  it('use actions pinned to a full commit SHA', () => {
    for (const { name, text } of workflows) {
      for (const line of lines(text).filter((l) => /^\s*(-\s+)?uses:/.test(l))) {
        const ref = line.replace(/^\s*(-\s+)?uses:\s*/, '');
        if (ref.startsWith('./')) continue;
        expect(ref, `${name}: ${line.trim()}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}(\s|$)/);
      }
    }
  });

  it('run container images pinned by digest', () => {
    for (const { name, text } of workflows) {
      const images = [
        ...lines(text)
          .filter((l) => /^\s*image:/.test(l))
          .map((l) => l.replace(/^\s*image:\s*/, '')),
        // Images named in scripts (`docker run <registry>/<image>`).
        ...text.split(/\s+/).filter((word) => REGISTRIES.some((registry) => word.startsWith(`${registry}/`))),
      ];
      for (const image of images) expect(image, `${name}: ${image}`).toMatch(/@sha256:[0-9a-f]{64}/);
    }
  });

  it('declare least-privilege token permissions and never run on untrusted triggers', () => {
    for (const { name, text } of workflows) {
      // Workflow-wide permissions read-only at most; a job that needs more asks for it itself.
      const top = text.match(/^permissions:\n((?: {2}.*\n)*)/m);
      expect(top, `${name}: top-level permissions`).not.toBeNull();
      expect(top![1], `${name}: top-level permissions are read-only`).not.toMatch(/: write/);
      // These run with secrets on code or artifacts from a fork.
      expect(text, name).not.toMatch(/\b(pull_request_target|workflow_run)\b/);
    }
  });

  it('check out without leaving the token on disk', () => {
    for (const { name, text } of workflows) {
      const all = lines(text);
      all.forEach((line, i) => {
        if (!/uses:\s*actions\/checkout@/.test(line)) return;
        expect(step(all, i).join('\n'), `${name}:${i + 1}`).toMatch(/persist-credentials:\s*false/);
      });
    }
  });

  it('never expand expressions inside shell scripts', () => {
    // `${{ … }}` in `run:` is pasted into the script before it runs: a branch name or a title can
    // become a command. Values go through `env:` and are read as shell variables.
    for (const { name, text } of workflows) {
      const all = lines(text);
      all.forEach((line, i) => {
        const inline = line.match(/^\s*(?:-\s+)?run:\s*(.*)$/);
        if (!inline) return;
        const script = /^[|>]/.test(inline[1]!) ? children(all, i).join('\n') : inline[1]!;
        expect(script, `${name}:${i + 1}`).not.toContain('${{');
      });
    }
  });

  it('give every job a time limit', () => {
    for (const { name, text } of workflows) {
      const all = lines(text);
      const jobsAt = all.indexOf('jobs:');
      expect(jobsAt, name).toBeGreaterThan(-1);
      all.forEach((line, i) => {
        if (i <= jobsAt || !/^ {2}[\w-]+:\s*$/.test(line)) return;
        expect(children(all, i).join('\n'), `${name}: job ${line.trim()}`).toMatch(/^ {4}timeout-minutes:/m);
      });
    }
  });

  it('are kept current by Dependabot along with npm, Docker and Compose', () => {
    const ecosystems = [...read('.github/dependabot.yml').matchAll(/package-ecosystem:\s*([\w-]+)/g)].map(
      (m) => m[1],
    );
    expect(ecosystems).toEqual(expect.arrayContaining(['npm', 'github-actions', 'docker', 'docker-compose']));
  });
});
