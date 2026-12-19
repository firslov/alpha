const test = require('node:test');
const assert = require('node:assert/strict');
const {evidence} = require('../scripts/release-ci.cjs');

test('only a first release with complete fresh push evidence may reuse CI', async () => {
  const repo='owner/repo', sha='a'.repeat(40), now=Date.now();
  const groups=[['core','desktop-ui'],['kernel (ubuntu-latest)','kernel (macos-latest)','kernel (windows-latest)'],['windows']];
  const check = (patch={}, jobPatch={}, count=1) => {
    let index=0;
    return evidence(repo,sha,async endpoint=>{
      if(endpoint.startsWith('workflows/release.yml'))return {total_count:count,workflow_runs:[{id:9}]};
      const base={status:'completed',conclusion:'success',head_sha:sha};
      if(endpoint.startsWith('runs/')) {
        const jobs=groups[index-1].map(name=>({...base,name,run_id:index,...jobPatch}));
        return {total_count:jobs.length,jobs};
      }
      return {total_count:1,workflow_runs:[{...base,id:++index,path:'.github/'+endpoint.split('/runs')[0],head_repository:{full_name:repo},head_branch:'main',event:'push',run_attempt:1,created_at:new Date(now).toISOString(),...patch}]};
    },'9',now);
  };
  assert.deepEqual(await check(),[1,2,3]);
  for(const patch of [{head_sha:'wrong'},{event:'pull_request'},{conclusion:'failure'},{run_attempt:2},{created_at:'2020-01-01'}])assert.equal(await check(patch),null);
  for(const patch of [{conclusion:'skipped'},{name:'unknown'},{run_id:99}])assert.equal(await check({},patch),null);
  assert.equal(await check({},{},2),null);
});
