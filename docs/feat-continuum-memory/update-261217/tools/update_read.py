from pathlib import Path
import json,re,sys
root=Path('/home/Data/ContinueMemory/longmemeval');rows=[json.loads(l) for l in open(root/'index.jsonl')]; cases=sorted((x['case_id'] for x in rows if x['question_type']=='knowledge-update' or x['case_id'].endswith('_abs')),key=lambda x:(x.endswith('_abs'),x))
for i in range(int(sys.argv[1]),int(sys.argv[2])):
    id=cases[i];d=json.loads((root/'cases'/f'{id}.json').read_text());print(i,id,d['current_user_query'].replace('\n',' '),d['reference']['answer']);dt='';gold={n for rd in d['memory_evidence']['rounds'] for n in rd['message_indices']}
    for n,m in enumerate(d['messages']):
        s=m['content']
        if s.startswith('Session Date:'):dt=s.split('\n')[0][14:];s=s[len(dt)+15:]
        if len(sys.argv)>3:
            if not re.search(sys.argv[3],s,re.I):continue
        elif n not in gold:continue
        if m['role']=='user' or len(sys.argv)>4:print(n,dt,m['role'],s)
