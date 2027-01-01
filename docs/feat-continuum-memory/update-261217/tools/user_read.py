"""按题号查看本支线的问题、参考与轮次原文。"""
from pathlib import Path
import json
import sys

root = Path('/home/Data/ContinueMemory/longmemeval')
ids = sorted(row['case_id'] for row in map(json.loads, (root/'index.jsonl').read_text().splitlines()) if row['question_type'] in ('single-session-user','single-session-preference') and not row['case_id'].endswith('_abs'))
for j in range(int(sys.argv[1]),int(sys.argv[2])):
    d = json.loads((root/'cases'/(ids[j]+'.json')).read_text())
    print(j,ids[j],d['current_user_query'],d['reference']['answer'])
    for r in d['memory_evidence']['rounds']:
        for i in r['message_indices']:
            m = d['messages'][i]
            print(i,m['role'],m['content'])
