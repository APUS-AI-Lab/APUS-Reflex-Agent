import json,sys,re
from pathlib import Path
p=Path('/home/Data/ContinueMemory/longmemeval');cases=sorted(z['case_id'] for z in map(json.loads,open(p/'index.jsonl')) if z['question_type']=='multi-session' and not z['case_id'].endswith('_abs'))
mode=sys.argv[1];data=Path('/home/APUS-LME-20261220/cases/multi.tsv')
def get(i): return json.load(open(p/'cases'/f'{cases[i-1]}.json'))
if mode=='add':
    seen=set(z.split('\t')[0] for z in open(data)) if data.exists() else set()
    for line in sys.stdin:
        i,nums,note=line.strip().split(maxsplit=2); d=get(int(i)); assert d['case_id'] not in seen
        for n in map(int,nums.split(',')):assert 0<=n<len(d['messages'])
        with data.open('a') as f: print(d['case_id'],nums,note,sep='\t',file=f)
    print(len(data.read_text().splitlines()))
elif mode=='check':
    done={}
    for line in data.read_text().splitlines():
        k,nums,note=line.split('\t');assert k not in done;done[k]=nums
    print(len(done),set(cases)^done.keys())
    for i in range(1,122):
        d=get(i); nums=set(map(int,done[cases[i-1]].split(','))); gold=set(idx for r in d['memory_evidence']['rounds'] for idx in r['message_indices'] if d['messages'][idx]['role']=='user')
        if nums!=gold:print(i,nums-gold,gold-nums)
else:
    idx=range(int(sys.argv[2]),int(sys.argv[3])+1) if mode=='read' else [int(sys.argv[2])]
    for i in idx:
        d=get(i);m=d['messages'];ev=d['memory_evidence']['rounds'];print('\n',i,cases[i-1],d['current_user_query'].replace('\n',' '),d['reference']['answer']);dt='';ids=set(idx for r in ev for idx in r['message_indices'])
        for j,h in enumerate(m):
            t=h['content'];
            if t.startswith('Session Date: '):dt=t[14:30];t=t.partition('\n')[2]
            if mode=='read' and j in ids and h['role']=='user' or mode=='extra' and str(j) in sys.argv[3:] or mode=='find' and re.search(sys.argv[3],t,re.I) and h['role']=='user':print(j,dt,t.replace('\n',' '))
