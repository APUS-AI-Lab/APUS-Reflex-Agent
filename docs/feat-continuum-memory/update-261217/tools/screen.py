"""隔离的文本对照：不导入项目，不运行 Agent 或判分器。"""
from pathlib import Path
from collections import Counter, defaultdict
from math import log1p, ceil
import json, re, sys, unicodedata
from hashlib import sha256

OUT = Path(__file__).resolve().parents[1]
DATA = Path(sys.argv[1])
MANIFEST = json.loads((DATA/'MANIFEST.json').read_text())
STOP=set('about after am an and are as at be been before by can did do does for from had has have how in is it me my of on or please should that the this to was were what when where which who why with would you your'.split())
WORDS=re.compile(r'[\w-]+')
LATIN=re.compile(r'[a-z0-9À-ÖØ-öø-ÿ]+|[^\w\s.,:;!?\'"()/\\\[\]{}_-]')

def u16(text):return len(text.encode('utf-16-le'))//2

def keep(text):
    b=text.strip().encode('utf-16-le')[:32768]
    if len(b)<=4096:return b.decode('utf-16-le','ignore')
    gap='…[source excerpt omitted]…'
    n=2048-u16(gap);h=ceil(n*2/3)
    return b[:2*h].decode('utf-16-le','ignore')+gap+b[-2*(n-h):].decode('utf-16-le','ignore')

def tokenize(s):
    return [t if t[0].isalnum() else '#' for t in LATIN.findall(unicodedata.normalize('NFKC',s).casefold())]

def subjects(q):
    base={w for w in WORDS.findall(q.lower()) if len(w)>1};base=base-STOP or base
    verbs=set(re.findall(r'\b(?:i|we|you|they|he|she|did|will|to|can|or|and)\s+(?=([a-z]+)\b)',q.lower()))
    terms=base.copy()
    for word in base:
        for w in word.split('-'):
            if len(w)<2 or w in STOP:continue
            terms.add(w)
            if re.fullmatch('[a-z]{3,}ies',w):terms.add(w[:-3]+'y')
            elif re.fullmatch('[a-z]{3,}[^s]s',w):terms.add(w[:-1])
            if w in verbs and re.fullmatch('[a-z]{4,}',w) and not w.endswith(('ed','ing','s')):
                terms.update([w+('d' if w.endswith('e') else 'ed'),w.removesuffix('e')+'ing'])
            if re.fullmatch('[a-z]{3,}(?:ed|ing)',w):
                r=re.sub('(ed|ing)$','',w);terms.update([r,r+'e'])
                if r[-1]==r[-2]:terms.add(r[:-1])
    for p in re.findall('[A-Z][a-z]+(?:[ \\t]+[A-Z][a-z]+)+',q):
        a=''.join(k[0] for k in p.lower().split() if k not in STOP)
        if len(a)>1:terms.add(a)
    return terms

def analyze(d):
    ms=d['messages'];q=d['reference']['question'];sub=subjects(q); qw=tokenize(q)
    qs=Counter(tuple(qw[j:j+n]) for n in range(2,9) for j in range(len(qw)-n+1) if '#' not in qw[j:j+n]); pairs={w for w in qs if len(w)==2};starts={w[0] for w in pairs}
    docs=[];df=Counter();ft=Counter();b=8192;recent=len(ms);sizes=Counter()
    for i in reversed(range(len(ms))):
        b-=ceil(u16(ms[i]['content'])/4)+8
        if b<0:break
        recent=i
    for i,m in enumerate(ms):
        raw=m['content'].strip();s=keep(raw) if m['role']=='assistant' else raw
        t={x for x in WORDS.findall(s.lower()) if len(x)>1}; parts=t|{z for x in t if '-' in x for z in x.split('-')};match=parts&sub
        match.update(w for w in sub if re.fullmatch('[a-z]{3,}[a-rt-z]',w) and w+'s' in parts and w+'s' not in sub)
        ft.update(match);tok=tokenize(s);freq=Counter();lens=Counter();run=0
        for j,v in enumerate(tok):
            if v=='#':
                if run>1:lens[run]+=1
                run=0;continue
            run+=1
            if v not in starts or j+1>=len(tok) or (v,tok[j+1]) not in pairs:continue
            for n in range(2,min(len(tok)-j,8)+1):
                w=tuple(tok[j:j+n]);
                if w not in qs:break
                freq[w]+=1
        if run>1:lens[run]+=1
        lengths={n:sum((k-n+1)*v for k,v in lens.items() if k>=n) for n in range(2,9)}
        sizes.update(lengths);df.update(freq.keys());docs.append((s,sorted(match),freq,lengths))
    routes=defaultdict(dict);N=len(docs);out=[]
    for i,(s,match,freq,lens) in enumerate(docs):
        scores=Counter()
        for w,tf in freq.items():
            n=len(w);idf=log1p((N-df[w]+0.5)/(df[w]+0.5));scores[n]+=qs[w]*idf*tf*2.2/(tf+1.2*(0.25+0.75*lens[n]*N/sizes[n]))
        for n,score in scores.items():routes[n][i]=score
        longest=max(freq,key=lambda w:(len(w),-df[w]),default=())
        out.append(dict(i=i,role=ms[i]['role'],length=u16(s),bytes=len(s.encode()),cut=s!=ms[i]['content'].strip(),phrase=' '.join(longest),df=df.get(longest,0),terms=match,topic=sum(log1p(N/ft[w]) for w in match),ranks={}))
    for n,sc in routes.items():
        prev=None
        for pos,(i,v) in enumerate(sorted(sc.items(),key=lambda kv:-kv[1]),1):
            if v!=prev:rank=pos;prev=v
            out[i]['ranks'][n]=rank
    return dict(first=recent,postings=sum(df.values()),docs=out,terms=sorted(sub))

with (OUT/'tools'/'screen.jsonl').open('w') as result:
    for file in sorted((DATA/'cases').glob('*.json')):
        body=file.read_bytes();assert sha256(body).hexdigest()==MANIFEST['files']['cases/'+file.name]
        data=json.loads(body);assert data['case_id']==file.stem
        print(json.dumps({'id':file.stem,**analyze(data)},ensure_ascii=False,separators=(',',':')),file=result)
print('文本对照已完成。')
