// Does each job of react/react-native's Meta import risk workflow (main's .github/workflows/meta-import-risk.yml) find
// the scripts it requires in the commit its "Checkout trusted base" step checks out for a given pull request?
// For each job, it resolves the step's `ref:` the way the pull_request_target event does, downloads
// .github/workflow-scripts/*.js at that commit, and runs the job's require() lines against them.
//   node repro.mjs [pull request number, default 59053]
// GITHUB_TOKEN, when set, authenticates the GitHub API calls; REPRO_WORKFLOW=<file> reads the workflow from that file
// instead of main's. Each request gets 30 s.
// Exit status: 1 while a job's require() fails with MODULE_NOT_FOUND for a script that main has, 0 when every job's
// require() loads, 2 when a step fails, a require() fails another way or a required script is missing on main too.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = 'react/react-native';
const WORKFLOW = '.github/workflows/meta-import-risk.yml';
const SCRIPTS = '.github/workflow-scripts';
const pr = process.argv[2] ?? '59053';

class StepFailed extends Error {}

/** @param {string} url */
async function get(url) {
  /** @type {Record<string, string>} */
  const headers = { 'User-Agent': 'repro-script' };
  if (url.startsWith('https://api.github.com/')) {
    headers.Accept = 'application/vnd.github+json';
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new StepFailed(`GET ${url}: ${String(error)}`);
  }
  if (!response.ok) throw new StepFailed(`GET ${url}: HTTP ${String(response.status)}`);
  return response;
}

/** @param {string} path */
async function api(path) {
  return (await get(`https://api.github.com/repos/${REPO}/${path}`)).json();
}

/**
 * The jobs of the workflow, each with its checkout steps' `ref:` and the scripts its steps require.
 * @param {string} text
 */
function jobsOf(text) {
  /** @type {{name: string, refs: string[], requires: string[]}[]} */
  const jobs = [];
  let inJobs = false;
  for (const line of text.split('\n')) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (/^\S/.test(line)) inJobs = false;
    if (!inJobs) continue;
    const job = /^ {2}([\w-]+):\s*$/.exec(line);
    if (job) jobs.push({ name: job[1], refs: [], requires: [] });
    const current = jobs.at(-1);
    if (!current) continue;
    if (/^\s+uses:\s*actions\/checkout@/.test(line)) current.refs.push('');
    const ref = /^\s+ref:\s*(.+?)\s*$/.exec(line);
    if (ref && current.refs.length > 0) current.refs[current.refs.length - 1] = ref[1];
    for (const match of line.matchAll(/require\('(\.\/\.github\/workflow-scripts\/[^']+)'\)/g)) {
      current.requires.push(match[1]);
    }
  }
  return jobs.filter((job) => job.requires.length > 0);
}

async function main() {
  const work = mkdtempSync(join(resolve(tmpdir()), 'meta-import-risk-'));
  try {
    const mainCommit = await api('commits/main');
    const mainSha = String(mainCommit.sha);
    console.log(`${REPO} main: ${mainSha} (${String(mainCommit.commit.committer.date)}); node ${process.version}`);

    const workflow = process.env.REPRO_WORKFLOW
      ? readFileSync(process.env.REPRO_WORKFLOW, 'utf8')
      : await (await get(`https://raw.githubusercontent.com/${REPO}/${mainSha}/${WORKFLOW}`)).text();
    console.log(`workflow: ${process.env.REPRO_WORKFLOW ?? `${WORKFLOW} at ${mainSha.slice(0, 10)}`}`);
    if (!/^\s+pull_request_target:/m.test(workflow)) throw new StepFailed('the workflow does not run on pull_request_target');

    const pull = await api(`pulls/${pr}`);
    const baseSha = String(pull.base.sha);
    const baseCommit = await api(`commits/${baseSha}`);
    console.log(`PR #${pr}: base.ref ${String(pull.base.ref)}, base.sha ${baseSha} (${String(baseCommit.commit.committer.date)}), head.sha ${String(pull.head.sha)}`);

    // On pull_request_target, github.sha and an actions/checkout step without `ref:` are the base branch's tip.
    /** @param {string} ref */
    const resolveRef = (ref) => {
      if (ref === '${{ github.event.pull_request.base.sha }}') return baseSha;
      if (['', '${{ github.sha }}', '${{ github.event.pull_request.base.ref }}', '${{ github.base_ref }}'].includes(ref)) {
        if (pull.base.ref !== 'main') throw new StepFailed(`PR #${pr} is based on ${String(pull.base.ref)}, not main`);
        return mainSha;
      }
      throw new StepFailed(`a checkout step's ref is ${ref}, which this script does not resolve`);
    };

    /** @type {Map<string, string[]>} */
    const listings = new Map();
    /** @param {string} sha */
    const scriptsAt = async (sha) => {
      const known = listings.get(sha);
      if (known) return known;
      /** @type {{name: string, type: string}[]} */
      const entries = await api(`contents/${SCRIPTS}?ref=${sha}`);
      const files = entries.filter((entry) => entry.type === 'file' && entry.name.endsWith('.js')).map((entry) => entry.name);
      listings.set(sha, files);
      return files;
    };

    /** @type {Map<string, string>} */
    const checkouts = new Map();
    /** @param {string} sha */
    const checkout = async (sha) => {
      const known = checkouts.get(sha);
      if (known) return known;
      const root = join(work, sha);
      mkdirSync(join(root, SCRIPTS), { recursive: true });
      const files = await scriptsAt(sha);
      for (const name of files) {
        const text = await (await get(`https://raw.githubusercontent.com/${REPO}/${sha}/${SCRIPTS}/${name}`)).text();
        writeFileSync(join(root, SCRIPTS, name), text);
      }
      console.log(`${SCRIPTS} at ${sha.slice(0, 10)}: ${String(files.length)} .js files`);
      checkouts.set(sha, root);
      return root;
    };

    const jobs = jobsOf(workflow);
    if (jobs.length === 0) throw new StepFailed('the workflow has no job that requires a workflow script');
    /** @type {string[]} */
    const failing = [];
    for (const job of jobs) {
      if (job.refs.length !== 1) throw new StepFailed(`job ${job.name} has ${String(job.refs.length)} checkout steps, not 1`);
      const sha = resolveRef(job.refs[0]);
      const root = await checkout(sha);
      const requireHere = createRequire(join(root, 'job.js'));
      console.log(`job ${job.name}: checkout ref ${job.refs[0] || '(none)'} -> ${sha.slice(0, 10)}`);
      for (const request of job.requires) {
        // github-script resolves a relative require() against the workspace, so the error names the absolute path.
        const checkoutRoot = root.replaceAll('\\', '/');
        const target = checkoutRoot + request.slice(1);
        try {
          requireHere(target);
          console.log(`  require('${request}'): loaded`);
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? error.code : undefined;
          const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
          console.log(`  require('${request}'): ${String(code)} ${message.replaceAll(checkoutRoot, '<checkout>')}`);
          if (code !== 'MODULE_NOT_FOUND' || !message.includes(target)) {
            throw new StepFailed(`require('${request}') in job ${job.name} failed another way`);
          }
          const name = request.slice(SCRIPTS.length + 3);
          if (!(await scriptsAt(mainSha)).includes(`${name}.js`)) {
            throw new StepFailed(`${SCRIPTS}/${name}.js is missing on main ${mainSha.slice(0, 10)} too`);
          }
          failing.push(`${job.name}: ${name}`);
        }
      }
    }

    if (failing.length > 0) {
      console.log(`SUMMARY: PR #${pr}, base.sha ${baseSha.slice(0, 10)}: ${String(failing.length)} require() calls of main's meta-import-risk.yml fail with MODULE_NOT_FOUND (${failing.join(', ')})`);
      return 1;
    }
    console.log(`SUMMARY: PR #${pr}, base.sha ${baseSha.slice(0, 10)}: every require() of main's meta-import-risk.yml loads`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.log(`STEP FAILED: ${error instanceof StepFailed ? error.message : String(error)}`);
  process.exitCode = 2;
}
