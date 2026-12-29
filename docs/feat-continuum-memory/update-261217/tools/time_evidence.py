from pathlib import Path
import sys,json
root=Path('/home/Data/ContinueMemory/longmemeval')
rows=sorted(x['case_id'] for x in map(json.loads,(root/'index.jsonl').read_text().splitlines()) if x['question_type']=='temporal-reasoning' and not x['case_id'].endswith('_abs'))
assert len(rows)==127
for j,key in enumerate(rows,1):
    if not int(sys.argv[1])<=j<=int(sys.argv[2]):continue
    d=json.loads((root/f'cases/{key}.json').read_text()); r=d['reference']; print(j,key,d['current_user_query'].split('\n')[0][14:],r['question'],'=',r['answer']); ms=d['messages'];date=''
    gold={i for x in d['memory_evidence']['rounds'] for i in x['message_indices']}
    for i,m in enumerate(ms):
        txt=m['content'];
        if txt.startswith('Session Date: '):date=txt.split('\n')[0][14:]; txt=txt.partition('\n')[2]
        if (i in gold or (len(sys.argv)>3 and any(int(a)<=i<=int(b) for a,b in [x.split('-') for x in sys.argv[3:]]))) and (m['role']=='user' or len(sys.argv)>3):print(i,date,m['role'][0],txt)
