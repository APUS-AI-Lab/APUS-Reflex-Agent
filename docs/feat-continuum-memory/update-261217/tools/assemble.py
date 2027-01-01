"""合并评阅结果和文本对照，保留标注、原文及历史回执的不同来源。"""
import json, sys, re, hashlib, collections
from pathlib import Path
from datetime import datetime
ROOT=Path(__file__).resolve().parents[1]; CASES=ROOT/'cases'; DATA=Path(sys.argv[1]); RUN=Path(sys.argv[2])
labels={'multi-session':'多会话','knowledge-update':'更新','temporal-reasoning':'时间','single-session-user':'用户','single-session-assistant':'助手','single-session-preference':'偏好'}
prior={};ref=collections.defaultdict(list); totals=collections.Counter(); snap={}; cases=[]; notes={}
for kind in ('assistant','user','update','time','multi'):
    for s in (CASES/(kind+'.tsv')).read_text().splitlines():
        k,indices,note=s.split('\t'); assert k not in notes and note;notes[k]=([int(x) for x in indices.split(',')],note)
manifest=json.loads((DATA/'MANIFEST.json').read_text()); assert len(notes)==manifest['cases']==500,len(notes)
for dt in ['20261217/on','20261217/off','20261220/on']:
    path=RUN/('longmemeval-web-'+dt)/'hub.json';raw=path.read_bytes();h=json.loads(raw)
    assert h['dataset_sha256']==manifest['source_sha256'] and set(h['expected_case_ids'])==set(notes)
    count=collections.Counter();rows={};judges=collections.Counter()
    for row in h['cases']:
        k=row['case_id'];sc=row.get('scorer') or {};receipt=h['score_receipts'].get(k,{})
        assert k not in rows and k in notes
        if row['missing'] or row['reward'] not in (0,1):state='缺分'
        else:
            state='对' if row['reward']==1 else '错';judges[sc.get('judge_model')]+=1
            if receipt.get('status')!='confirmed':state+='（待确认）'
        count[state]+=1
        rows[k]={'判分':state,'奖励':row['reward'],'缺分':row['missing'],'回执状态':receipt.get('status'),'判分模型':sc.get('judge_model'),'判分模式':sc.get('judge_mode'),'脚本摘要':sc.get('script_sha256'),'判分时间':receipt.get('timestamp')}
    count['无行']=500-len(rows);print(dt,dict(count),dict(judges));prior[dt]=rows
    snap[dt]={'来源':str(path),'摘要':hashlib.sha256(raw).hexdigest(),'批次':h['evaluation_id'],'汇总':count,'模型':judges,'数据摘要':h['dataset_sha256'],'题目':rows}
(ROOT/'audit/old-runs.json').write_text(json.dumps(snap,ensure_ascii=False,indent=2))
# 只记录原始消息位置与摘要。核实本地数据版本后，才从原件取出被首尾摘录省略的短语。
critical = {
    '58470ed2': (342, 1629, 19, '4a1e1e510e1c484a2150f7969a44ec32244a5883ea40b0e6699b2edaca835f40'),
    '8752c811': (121, 1505, 13, '925dc8db600909b4385261f3252f0dbd12b5839a47825303cf6737bffb3741cc'),
    '89527b6b': (179, 1606, 10, '9541fafd1bb887834d59f9803548dc83165c431adfc7443aba09c3e16ea32408'),
}
checks={'普通':'答出完整事实或全部必要步骤，不能只给部分信息。','时间':'给出事件锚点及正确日期、顺序或间隔；数量容差不替代正确时点。','偏好':'把回忆到的约束用于具体推荐，不只复述背景。','更新':'说明在所问时点适用的值；若并列旧值，明确区分。','拒答':'说明已知事实与所问前提的差别，指出缺项，不作无依据推断。'}
flags={'漏段':'助手关键原文落在被省略段','长答':'审阅依据包含超过写入长度上限的助手消息','需准入':'审阅依据含助手消息，需验证执行准入或原文通道','无词':'至少一条核对消息在近期外且未见词组和主题词','补词':'至少一条核对消息在近期外仅有主题词线索','弱排':'至少一条核对消息在近期外，命中词组但各路估算名次均在 16 之后','近全':'核对消息均在估算近期范围内','近外':'核对消息均在估算近期范围外','部分近':'核对消息部分在估算近期范围内','联合':'审阅需要核对两条以上消息，含对照或替代来源','非标':'审阅时另用了标注外消息','晚记':'至少一条核对消息所在会话的时间晚于提问时间','字节':'至少一条拟入库正文超过 2,048 字节','总长':'所列核对消息拟入库正文合计超过 8,192 字节','行数':'全收假设下匹配的词组与记录对超过 1,000','超八':'所列核对消息多于 8 条','拒答':'拒答题，应校验前提','参考核查':'须单独核查参考条件或语义差异'}
recheck={'370a8ff4','2133c1b5','0bc8ad93','0db4c65d','gpt4_1916e0ea','66f24dbb','dc439ea3'}
def clean(s):return re.sub(r'\s+',' ',s).replace('<','&lt;').replace('>','&gt;').replace('|','\\|').strip()
def rank(x):return min(x['ranks'].values(),default=999999)
def rate(x):return (rank(x),-len(x['ranks']),-x['topic'],x['i'])
def compact(x):return ','.join(str(i) for i in x)
def diag(x):
    if x['phrase']:return '“'+x['phrase']+'”〔'+str(x['df'])+' 条，最佳第 '+str(rank(x))+'〕'
    if x['terms']:return '仅主题词 '+', '.join(x['terms'][:5])
    return '未见直接词组或主题词'
def brief(t):
    if len(t)<=290:return t
    return t[:145]+' … '+t[-130:]
with (ROOT/'tools/screen.jsonl').open() as source,(CASES/'review.jsonl').open('w') as output:
    for s in source:
        a=json.loads(s);k=a['id'];m=a['docs'];first=a['first'];nums,note=notes[k];assert len(nums)==len(set(nums)),k
        d=json.loads((DATA/'cases'/(k+'.json')).read_text());ms=d['messages'];assert len(ms)==len(m) and all(0<=i<len(ms) for i in nums);q=d['reference']['question'];ans=d['reference']['answer'];typ=labels[d['question_type']];ab=k.endswith('_abs');branch='拒答' if ab else typ if typ in ['更新','偏好','时间'] else '普通'
        tag=d['memory_evidence'];gold={i:r['locator'] for r in tag['rounds'] for i in r['message_indices']};selected=[m[i] for i in nums];recent=[i for i in nums if i>=first];afar=[m[i] for i in nums if i<first]; times=[];ordinal=0;start=-1;dt='';ask=d['current_user_query'].splitlines()[0].removeprefix('Current Date: ')
        for i,msg in enumerate(ms):
            if msg['content'].startswith('Session Date: '):ordinal+=1;start=i;dt=msg['content'].splitlines()[0][14:]
            times.append((ordinal,start,dt))
        risks=[]
        def add(key,pred):
            if pred:risks.append(key);ref[key].append(k)
        add('漏段',k in critical);add('需准入',any(x['role']=='assistant' for x in selected));add('长答',any(x['cut'] for x in selected));add('无词',any(not x['phrase'] and not x['terms'] for x in afar));add('补词',any(not x['phrase'] and x['terms'] for x in afar));add('弱排',any(x['phrase'] and rank(x)>16 for x in afar));add('近全',not afar);add('近外',not recent);add('部分近',recent and afar);add('联合',len(nums)>1);add('非标',set(nums)-gold.keys());add('晚记',any(times[i][2]>ask for i in nums));add('字节',any(x['bytes']>2048 for x in selected));add('总长',sum(x['bytes'] for x in selected)>8192);add('行数',a['postings']>1000);add('超八',len(nums)>8);add('拒答',ab);add('参考核查',k in recheck)
        if k in critical:
            index, start, size, digest = critical[k]
            original = ms[nums[-1]]['content'].strip()
            assert nums[-1] == index and hashlib.sha256(original.encode()).hexdigest() == digest
            phrase = original[start:start + size]
            assert len(phrase) == size and phrase in original[1348:-674]
        def entry(x):
            i=x['i'];o,st,t=times[i];return {'消息':i,'角色':x['role'],'会话序号从一计':o,'首消息':st,'会话日期':t,'标注位置':gold.get(i),'原文':ms[i]['content'],'按规则首尾截取':x['cut'],'拟入库字节':x['bytes'],'近期估计':i>=first,'最长匹配示例':x['phrase'],'示例匹配记录数':x['df'],'主题词':x['terms'],'各窗长独立估算名次':x['ranks']}
        pool=sorted((x for x in m if x['i'] not in gold and x['i'] not in nums and (x['ranks'] or x['terms'])),key=rate);peer=pool[0] if pool else None
        hist={dt:rows.get(k,{}).get('判分','无行') for dt,rows in prior.items()}
        reason=[];action=[]
        if '漏段' in risks:reason.append('即使准入，首尾摘录也丢掉关键短语 '+phrase+'，只取该记录不足以复原答案。');action.append('按来源读回中段并核实原句')
        elif '需准入' in risks:reason.append('助手消息必须先通过执行事实准入，不能仅凭回放完成认定已入库。');action.append('区分历史说法与已执行事实，核准入及原句')
        else:reason.append('所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。')
        if '无词' in risks:reason.append('部分远端消息缺直接词面入口，单靠相同分类不足以挽回。');action.append('从同段已命中的事实查关联来源')
        if '补词' in risks:reason.append('有消息须靠主题词等补充线索竞争，不能只靠七路词组。');action.append('保留单词补充及其来源')
        if '弱排' in risks:reason.append('有词组命中落在估算浅层名次之外，需核融合前截断。');action.append('按缺失事实预留候选')
        if afar and not any(v in risks for v in ('无词','补词','弱排')):reason.append('近期外核对项均有至少一路进入估算前 16 的词组线索，仍需通过融合、逐条判定和摘录。')
        if not afar:reason.append('按近期预算估计可直接见到这些原文，无需把答对归功于召回。')
        if '字节' in risks or '总长' in risks:reason.append('需核对摘录位置与总字节，记录入选不代表答案句可见。');action.append('围绕答案所需字段选摘')
        if '行数' in risks:reason.append('全收对照超过倒排行预算，须按真实准入集合复核。')
        if '晚记' in risks:reason.append('注意会话时间晚于提问；先区分陈述时间与事实时间。')
        action.append({'拒答':'核对所问前提及缺失项','时间':'绑定原会话日期后核算端点','更新':'确认对象、有效期和更新方向','偏好':'将限制落实到建议中'}.get(branch,'按独立事件核对数量和覆盖' if typ=='多会话' else '核对主体与所问属性'))
        record={'题号':k,'题型':d['question_type'],'提问':d['current_user_query'],'参考':ans,'原标注':tag,'核对消息':[entry(x) for x in selected],'标注外竞争示例':entry(peer) if peer else None,'消息数':len(ms),'近期起点估计':first,'词组倒排行估计':a['postings'],'检查项':risks,'证据与回答':note,'写入至召回的条件判断':''.join(reason),'改进与验证':'；'.join(action),'判分分支':branch,'判分要求':checks[branch],'旧批次':hist,'本版实测':None}
        print(json.dumps(record,ensure_ascii=False,separators=(',',':')),file=output)
        group=(len(cases)//10)+1;path=f'cards-{group:02}.md';line=5+(len(cases)%10)*16;cases.append((k,typ,branch,nums,note,risks,hist,path,line));totals[typ]+=1
        if len(cases)%10==1:page=['# 逐题核对 · 第 '+str(group)+' 组','','[返回题号索引](catalog.md) · [口径及限制](../method.md)。编号从 0 起；名次为条件估计，不是最终召回。原文与逐路名次见同题 [完整记录](review.jsonl)。','']
        assert len(page)+1==line
        fmt='；'.join(f"{i}（{'用户' if m[i]['role']=='user' else '助手'}，{times[i][2]}）：{diag(m[i])}" for i in nums)
        contender='无' if not peer else f"{peer['i']}（{diag(peer)}），不预判其是否无关：{clean(brief(ms[peer['i']]['content']))}"
        page.extend([f'## {k} · {typ} · {branch}判分','',f"**问题**（{ask}）：{clean(q)}",'',f'**参考**：{clean(ans)}','',f'**怎样答、有何陷阱**：{note} {checks[branch]}','',f'**核对原文及可检索线索**：[源文件](../../Data/ContinueMemory/longmemeval/cases/{k}.json) · {fmt}。历史 {len(ms)} 条，估算近期从 {first} 起；所列近期内编号：{compact(recent) or "无"}。','',f'**条件判断**：{"".join(reason)} 建议：{"；".join(action)}。','',f'**标注外竞争示例**：{contender}','',f'**旧记录**（非本版）：'+ '；'.join(dt+' '+v for dt,v in hist.items())+'。本版最终召回、回答及判分均未实测。',''])
        if len(cases)%10==0:(CASES/path).write_text('\n'.join(page)+'\n')
assert len(cases)==len({c[0] for c in cases})==500
refs={c[0]:f'[{c[0]}]({c[-2]}#L{c[-1]})' for c in cases}
with (CASES/'catalog.md').open('w') as out:
    print('# 按题号定位 500 份审阅记录\n\n按题号排序。点击题号查看问题、原文编号、推理、检索条件及旧判决。按机制查题见[问题清单](risks.md)。\n',file=out)
    for i in range(0,500,5):print('- '+' · '.join(list(refs.values())[i:i+5]),file=out)
with (CASES/'risks.md').open('w') as out:
    print('# 按机制查题\n\n各组可重叠。核对消息包含主证、替代或反例，并非每条都必须同时召回。除明确核实的截取位置外，均不能当作运行失败数。[口径](../method.md)\n',file=out)
    for f,v in flags.items():
        print('## '+v+'：'+str(len(ref[f]))+' 题\n\n'+(' · '.join(refs[k] for k in ref[f]) or '未见符合条件的题目。')+'\n',file=out)
with (CASES/'summary.tsv').open('w') as out:
    print('题号','题型','判分分支','核对消息','证据与回答','检查项',*prior,'分组文件','行号',sep='\t',file=out)
    for k,t,b,nums,note,r,h,p,l in cases:print(k,t,b,compact(nums),note,compact(r),*h.values(),p,l,sep='\t',file=out)
print(totals,{k:len(v) for k,v in ref.items()});print('核对来源数',sum(len(c[3]) for c in cases))
for typ in labels.values():
    a=[c for c in cases if c[1]==typ];print(typ,len(a),[sum(f in c[5] for c in a) for f in ['近外','无词','补词','弱排','晚记','需准入','非标']],collections.Counter(c[6]['20261220/on'] for c in a))
for k in ['001be529','8752c811','89527b6b','58470ed2','370a8ff4','2133c1b5','dc439ea3','00ca467f','01493427','0862e8bf_abs','06878be2']:print(k,refs[k],prior['20261220/on'].get(k,{}).get('判分'))
