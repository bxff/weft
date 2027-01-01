#!/usr/bin/env python3
"""Trusted hosted reporter only; no benchmark execution or private raw artifacts."""
import json
import os
import re
import urllib.request
from mako_report import COMMIT, MARKER, render, validate_envelope

BOT='github-actions[bot]'

def matching_comment(comments):
    matches=[c for c in comments if c.get('user',{}).get('login')==BOT and
             isinstance(c.get('body'),str) and c['body'].startswith(MARKER+'\n')]
    if len(matches)>1:raise ValueError('multiple owned sticky reports; refusing to overwrite ambiguously')
    return matches[0] if matches else None

def publish(api, pr, report, hosted_link, reviewed_baseline=None):
    validate_envelope(report)
    current=api('GET',f'/pulls/{pr}')
    if current.get('state')!='open':raise ValueError('PR is closed; report not published')
    base=current['base']['sha']
    body=render(report,current['head']['sha'],base_sha=base,reviewed_baseline=reviewed_baseline)
    if hosted_link:body+='\n\n[Hosted summary publication run]('+hosted_link+')'
    pages=[]
    for page in range(1,101):
        result=api('GET',f'/issues/{pr}/comments?per_page=100&page={page}')
        if not isinstance(result,list):raise ValueError('unexpected comments response')
        pages.extend(result)
        if len(result)<100:break
    else:raise ValueError('comment pagination exceeded bound')
    existing=matching_comment(pages)
    if existing:
        if existing['body']==body:return 'unchanged'
        api('PATCH',f'/issues/comments/{int(existing["id"])}',{'body':body})
        return 'updated'
    api('POST',f'/issues/{pr}/comments',{'body':body})
    return 'created'

def main():
    if os.environ.get('GITHUB_ACTIONS')!='true':raise ValueError('publisher runs only in a trusted hosted GitHub workflow')
    repo=os.environ['GITHUB_REPOSITORY']
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+',repo):raise ValueError('invalid repository')
    if os.environ['GITHUB_REF']!=f'refs/heads/{os.environ["DEFAULT_BRANCH"]}':
        raise ValueError('reporter must execute on trusted default branch')
    owner=os.environ['REPOSITORY_OWNER']
    maintainers=json.loads(os.environ.get('MAINTAINERS','[]'))
    if not isinstance(maintainers,list) or any(not isinstance(x,str) or not re.fullmatch(r'[A-Za-z0-9-]+',x) for x in maintainers):
        raise ValueError('invalid repository maintainer allowlist')
    approved=set([owner,*maintainers])
    if os.environ['GITHUB_ACTOR'] not in approved or os.environ['TRIGGERING_ACTOR'] not in approved:
        raise ValueError('only trusted repository owner/maintainer can publish performance data')
    reviewed=os.environ.get('REVIEWED_BASELINE_SHA') or None
    if reviewed is not None and not COMMIT.fullmatch(reviewed):raise ValueError('invalid explicit reviewed baseline SHA')
    pr=int(os.environ['PR_NUMBER']);run=int(os.environ['GITHUB_RUN_ID'])
    if pr<1 or run<1:raise ValueError('invalid PR/run identity')
    report=json.loads(os.environ['SANITIZED_REPORT'])
    token=os.environ['GITHUB_TOKEN']
    prefix='https://api.github.com/repos/'+repo
    def api(method,path,data=None):
        req=urllib.request.Request(prefix+path,method=method,
            data=None if data is None else json.dumps(data).encode(),
            headers={'Authorization':'Bearer '+token,'Accept':'application/vnd.github+json',
                     'Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'})
        with urllib.request.urlopen(req,timeout=30) as r:return json.load(r)
    print('Sticky Mako report:',publish(api,pr,report,f'https://github.com/{repo}/actions/runs/{run}',reviewed))

if __name__=='__main__':main()
