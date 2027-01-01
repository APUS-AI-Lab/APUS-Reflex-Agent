"""按来源和风险定位到每题，重新核对原文与摘要。"""
import json, hashlib, re, sys, collections
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]; BASE=ROOT/'cases';src=Path(sys.argv[1]);manifest=json.loads((src/'MANIFEST.json').read_text());rows=[];groups=collections.defaultdict(list);matched=collections.defaultdict(list)
for j,line in enumerate((BASE/'review.jsonl').open()):
    q=json.loads(line);k=q['题号'];f=q['检查项'];a=q['核对消息'];h=q['旧批次'];p=src/'cases'/(k+'.json');d=json.loads(p.read_text());assert hashlib.sha256(p.read_bytes()).hexdigest()==manifest['files']['cases/'+p.name]
    assert d['current_user_query']==q['提问'] and d['reference']['answer']==q['参考'] and d['memory_evidence']==q['原标注']
    for x in a:
        m=d['messages'][x['消息']];assert m['role']==x['角色'] and m['content']==x['原文'];assert x['会话日期'] in d['messages'][x['首消息']]['content']
    g=next((name for condition,name in [('拒答','前提或信息不足'),('漏段','已定位关键片段丢失'),('近全','核对项均在估算近期内'),('无词','有近期外核对项未见两种词面线索'),('补词','有近期外核对项只见主题词'),('弱排','有近期外核对项各词组路均在估算第 16 名后')] if condition in f),'近期外核对项都有一路词组估算进入前 16')
    card=f'cards-{j//10+1:02}.md';ln=j%10*16+5;link=f'[{k}]({card}#L{ln})';groups[g].append(link);rows.append(k)
    if h['20261220/on'] in ['对','错'] and h['20261217/off'] in ['对','错']:matched[(h['20261220/on'],h['20261217/off'])].append(link)
    lines=(BASE/card).read_text().splitlines();assert lines[ln-1].startswith('## '+k+' ')
    lines[ln+7]=lines[ln+7].replace('[源文件]',f'[逐条原文](review.jsonl#L{j+1}) · [源文件]') if '逐条原文' not in lines[ln+7] else lines[ln+7]
    lines[ln+9]=lines[ln+9].replace('远端消息','较早的消息').replace('近期外核对项均有至少一路进入估算前 16 的词组线索','近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16').replace('估算浅层名次之外','各词组路估算前 16 名之外')
    if '漏段' in f:lines[ln+9]=lines[ln+9].replace('建议：','助手消息还需先通过执行准入。建议：') if '还需先' not in lines[ln+9] else lines[ln+9]
    (BASE/card).write_text('\n'.join(lines)+'\n')
assert len(rows)==len(set(rows))==500
with (BASE/'groups.md').open('w') as file:
    print('# 按首要核对条件定位\n\n先分离拒答和已核实的关键缺段，再看近期可见性与直接线索。按下列顺序每题只归一次，不能用作成功率。全部交叉条件见[按机制查题](risks.md)。\n',file=file)
    for name in ['前提或信息不足','已定位关键片段丢失','核对项均在估算近期内','有近期外核对项未见两种词面线索','有近期外核对项只见主题词','有近期外核对项各词组路均在估算第 16 名后','近期外核对项都有一路词组估算进入前 16']:
        ids=groups[name];print(f'## {name}：{len(ids)} 题\n',file=file)
        for i in range(0,len(ids),10):print('- '+' · '.join(ids[i:i+10]),file=file)
        print(file=file)
    print('## 两次历史记录中都有确认分数的题\n\n左为 12 月 20 日开启，右为 12 月 17 日关闭。批次、日期和运行条件未对齐，不能据此认定因果。\n',file=file)
    for (a,b),ids in sorted(matched.items()):print(f'- 开启{a}、关闭{b}，共 {len(ids)} 题：'+' · '.join(ids),file=file)
print('逐题身份与原文一致',len(rows),'题；旧批次交集',sum(map(len,matched.values())))
