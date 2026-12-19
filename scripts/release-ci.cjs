// Reuse only a complete, fresh main push. Unavailable evidence means run CI.
const gates = {
  'core-checks': ['core', 'desktop-ui'],
  'kernel-compat': ['ubuntu', 'windows', 'macos'].map(os => `kernel (${os}-latest)`),
  'windows-compat': ['windows'],
};
async function evidence(repo, sha, get, currentId = process.env.GITHUB_RUN_ID, now = Date.now()) {
  // Never mask a previous release failure for this SHA with an earlier green push.
  const releases = await get(`workflows/release.yml/runs?head_sha=${sha}&per_page=2`);
  if (releases.total_count !== 1 || String(releases.workflow_runs[0].id) !== currentId) return null;
  const ids = [];
  for (const [gate, expected] of Object.entries(gates)) {
    const path = `${gate}.yml`;
    const result = await get(`workflows/${path}/runs?branch=main&event=push&head_sha=${sha}&per_page=2`);
    const run = result.workflow_runs?.[0];
    const age = now - Date.parse(run?.created_at);
    if (result.total_count !== 1 || !run || run.path !== `.github/workflows/${path}` ||
        run.head_sha !== sha || run.event !== 'push' || run.head_branch !== 'main' ||
        run.head_repository?.full_name !== repo || run.status !== 'completed' || run.conclusion !== 'success' ||
        run.run_attempt !== 1 || !(age >= 0 && age < 86400000)) return null;
    const {jobs, total_count} = await get(`runs/${run.id}/jobs?filter=latest`);
    if (total_count !== expected.length || jobs.length !== expected.length || !expected.every(name =>
      jobs.some(job => job.name === name && job.head_sha === sha && job.run_id === run.id &&
        job.status === 'completed' && job.conclusion === 'success'))) return null;
    ids.push(run.id);
  }
  return ids;
}
module.exports = {evidence};
if (require.main === module) {
  const {GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GH_TOKEN, GITHUB_OUTPUT} = process.env;
  evidence(repo, sha, async endpoint => {
    const response = await fetch(`https://api.github.com/repos/${repo}/actions/${endpoint}`, {
      headers: {Authorization: `Bearer ${GH_TOKEN}`}, signal: AbortSignal.timeout(8000), redirect: 'error',
    });
    if (!response.ok) throw Error(`GitHub Actions HTTP ${response.status}`);
    return response.json();
  }).then(ids => {
    if (!ids) return console.log('No equivalent green push; running release checks.');
    console.log('Verified push runs:', ids.join(', '));
    require('node:fs').appendFileSync(GITHUB_OUTPUT, 'verified=true\n');
  }).catch(error => console.warn('Running release checks:', error.message));
}
