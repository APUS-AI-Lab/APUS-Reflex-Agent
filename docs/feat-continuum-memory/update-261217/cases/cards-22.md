# 逐题核对 · 第 22 组

[返回题号索引](catalog.md) · [口径及限制](../method.md)。编号从 0 起；名次为条件估计，不是最终召回。原文与逐路名次见同题 [完整记录](review.jsonl)。

## 80ec1f4f · 多会话 · 普通判分

**问题**（2023/03/03 (Fri) 23:25）：How many different museums or galleries did I visit in the month of February?

**参考**：2

**怎样答、有何陷阱**：2月15日去The Art Cube，8日去自然历史博物馆，共两处；艺术家名字和恐龙展不是另外两处场馆。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L211) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/80ec1f4f.json) · 278（用户，2023/03/03 (Fri) 11:38）：仅主题词 visited；330（用户，2023/03/03 (Fri) 15:10）：“in the”〔124 条，最佳第 30〕。历史 487 条，估算近期从 467 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。有词组命中落在各词组路估算前 16 名之外，需核融合前截断。 建议：保留单词补充及其来源；按缺失事实预留候选；按独立事件核对数量和覆盖。

**标注外竞争示例**：352（“museums or galleries”〔2 条，最佳第 1〕），不预判其是否无关：Session Date: 2023/03/03 (Fri) 15:51 I'm looking for some art inspiration. Can you suggest any local art museums or galleries that offer workshops or classes? By the way, I recently got back into art after attending a guided workshop at the Modern Art Museum in January.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 对。本版最终召回、回答及判分均未实测。

## 80ec1f4f_abs · 多会话 · 拒答判分

**问题**（2023/03/03 (Fri) 23:44）：How many different museums or galleries did I visit in December?

**参考**：0. You did not mention visitng any museum in December

**怎样答、有何陷阱**：1 月参观现代艺术博物馆，2 月去 The Art Cube 和自然历史博物馆。12 月没有被提到的参观记录，按记录计 0 家，不能断言现实中一次没去。 说明已知事实与所问前提的差别，指出缺项，不作无依据推断。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L212) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/80ec1f4f_abs.json) · 0（用户，2023/03/03 (Fri) 00:09）：仅主题词 visited；99（用户，2023/03/03 (Fri) 05:32）：“museums or galleries”〔2 条，最佳第 1〕；417（用户，2023/03/03 (Fri) 21:35）：仅主题词 museum。历史 479 条，估算近期从 451 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；核对所问前提及缺失项。

**标注外竞争示例**：229（“how many”〔5 条，最佳第 3〕），不预判其是否无关：I'll try those tips out. By the way, do you know if there's any way to check how many hours I've spent playing Assassin's Creed Odyssey? I've been playing it on and off since November 20th, and I'm curious to know how much time I've invested in the game so far.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 81507db6 · 多会话 · 普通判分

**问题**（2023/07/21 (Fri) 23:33）：How many graduation ceremonies have I attended in the past three months?

**参考**：3

**怎样答、有何陷阱**：两个月前Emma的学前毕业礼、几周前Alex的培训结业礼和Rachel的硕士毕业礼，共3次；别只数学历教育。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L213) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/81507db6.json) · 153（用户，2023/07/21 (Fri) 09:29）：仅主题词 attended, graduation, months；279（用户，2023/07/21 (Fri) 13:23）：仅主题词 attended, graduation；313（用户，2023/07/21 (Fri) 14:52）：仅主题词 attended, ceremony, graduation。历史 510 条，估算近期从 485 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；按独立事件核对数量和覆盖。

**标注外竞争示例**：219（“in the past”〔3 条，最佳第 1〕），不预判其是否无关：I think I'll start by checking out The North Face and Canada Goose websites, and then move on to ThredUp and eBay to see what they have in terms … ing a coat with a removable fleece liner or a coat with a waterproof and breathable membrane, like Gore-Tex or similar technology?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 830ce83f · 更新 · 更新判分

**问题**（2023/06/13 (Tue) 15:15）：Where did Rachel move to after her recent relocation?

**参考**：the suburbs

**怎样答、有何陷阱**：先用 342 确认 344 中的她指 Rachel，当时搬到芝加哥；479 说刚又搬回郊区。答郊区，不要补成具体城市。 说明在所问时点适用的值；若并列旧值，明确区分。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L214) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/830ce83f.json) · 342（用户，2023/05/24 (Wed) 22:23）：仅主题词 rachel；344（用户，2023/05/24 (Wed) 22:23）：未见直接词组或主题词；479（用户，2023/05/27 (Sat) 04:45）：仅主题词 rachel。历史 511 条，估算近期从 483 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。部分较早的消息缺直接词面入口，单靠相同分类不足以挽回。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：从同段已命中的事实查关联来源；保留单词补充及其来源；确认对象、有效期和更新方向。

**标注外竞争示例**：67（“move to”〔6 条，最佳第 1〕），不预判其是否无关：Yes, badgers may move to a different location if there is a drought. During droughts, there is often a scarcity of water and food for badgers, wh … l, badgers may need to move to new areas with better resources, which can impact their behavior and movement within their habitat.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 错；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 8464fc84 · 助手 · 普通判分

**问题**（2023/05/30 (Tue) 23:01）：I'm planning to visit the Vatican again and I was wondering if you could remind me of the name of that famous deli near the Vatican that serves the best cured meats and cheeses?

**参考**：Roscioli

**怎样答、有何陷阱**：按熟食店及腌肉奶酪定位 Roscioli；同段另两家餐馆和咖啡店不符合。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L215) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/8464fc84.json) · 292（助手，2023/05/26 (Fri) 15:26）：“that serves the best cured meats”〔1 条，最佳第 1〕。历史 484 条，估算近期从 464 起；所列近期内编号：无。

**条件判断**：助手消息必须先通过执行事实准入，不能仅凭回放完成认定已入库。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：区分历史说法与已执行事实，核准入及原句；核对主体与所问属性。

**标注外竞争示例**：239（“and i was wondering if you could”〔4 条，最佳第 1〕），不预判其是否无关：Session Date: 2023/05/25 (Thu) 10:44 I'm planning to attend another music festival soon and I was wondering if you could suggest some ways to kee … planning to bring my trusty brown Fjallraven cross-body bag, which has been great for carrying my phone, wallet, and water bottle.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 852ce960 · 更新 · 更新判分

**问题**（2023/12/18 (Mon) 04:17）：What was the amount I was pre-approved for when I got my mortgage from Wells Fargo?

**参考**：$400,000

**怎样答、有何陷阱**：Wells Fargo 的预批额度先报 35 万美元，后回忆为 40 万美元，参考取后一次。房价 32.5 万不是额度；后一次未明说重新获批。 说明在所问时点适用的值；若并列旧值，明确区分。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L216) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/852ce960.json) · 26（用户，2023/08/11 (Fri) 00:01）：“pre approved for”〔3 条，最佳第 1〕；364（用户，2023/11/30 (Thu) 00:36）：“when i got”〔1 条，最佳第 1〕。历史 396 条，估算近期从 360 起；所列近期内编号：364。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：确认对象、有效期和更新方向。

**标注外竞争示例**：172（“for when i”〔1 条，最佳第 3〕），不预判其是否无关：I'm definitely excited to try out all of these activities, but I'm also wondering if there are any more laid-back options for when I just want to relax. Do cruise directors plan activities like that too?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 853b0a1d · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 21:54）：How old was I when my grandma gave me the silver necklace?

**参考**：18

**怎样答、有何陷阱**：银项链是祖母在用户 18 岁生日时送的。几个月前是项链丢失时间，不是获赠时的年龄。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L217) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/853b0a1d.json) · 157（用户，2023/05/22 (Mon) 16:18）：“my grandma gave me”〔2 条，最佳第 1〕。历史 512 条，估算近期从 481 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：核对主体与所问属性。

**标注外竞争示例**：159（“my grandma gave me”〔2 条，最佳第 2〕），不预判其是否无关：I'm going to start by adding the silver necklace my grandma gave me on my 18th birthday. I'll write in the "Provenance/Story" column that it was … s house during a sleepover. I'm still hoping to find it, but in the meantime, I'm making a note to ask my friend if she's seen it.

**旧记录**（非本版）：20261217/on 对；20261217/off 对；20261220/on 对。本版最终召回、回答及判分均未实测。

## 8550ddae · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 23:51）：What type of cocktail recipe did I try last weekend?

**参考**：lavender gin fizz

**怎样答、有何陷阱**：上周末实际尝试的是 lavender gin fizz。Lavender Dream 只是感兴趣的另一款，尽管助手后面又提它，也不能拿来替代已尝试的配方。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L218) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/8550ddae.json) · 43（用户，2023/05/22 (Mon) 08:41）：“last weekend”〔2 条，最佳第 4〕；44（助手，2023/05/22 (Mon) 08:41）：仅主题词 cocktail, recipe, type。历史 453 条，估算近期从 423 起；所列近期内编号：无。

**条件判断**：助手消息必须先通过执行事实准入，不能仅凭回放完成认定已入库。有消息须靠主题词等补充线索竞争，不能只靠七路词组。需核对摘录位置与总字节，记录入选不代表答案句可见。 建议：区分历史说法与已执行事实，核准入及原句；保留单词补充及其来源；围绕答案所需字段选摘；核对主体与所问属性。

**标注外竞争示例**：344（“what type of”〔1 条，最佳第 1〕），不预判其是否无关：I love these suggestions! I think I'll go with the Creamy Mushroom Sauce with Prosciutto and Sage for the main course. What type of cheese would … anger for my cooking skills - I just made homemade spaghetti and fettuccine from scratch in my pasta making class a few weeks ago!

**旧记录**（非本版）：20261217/on 对；20261217/off 对；20261220/on 错。本版最终召回、回答及判分均未实测。

## 85fa3a3f · 多会话 · 普通判分

**问题**（2023/05/30 (Tue) 19:55）：What is the total cost of the new food bowl, measuring cup, dental chews, and flea and tick collar I got for Max?

**参考**：$50

**怎样答、有何陷阱**：食盆15、量杯5、一包洁齿棒10、驱虫项圈20美元，共50美元。项圈在未标注的80；粮食月费恰为50美元，答对数字也可能取错证据。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L219) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/85fa3a3f.json) · 76（用户，2023/05/22 (Mon) 07:04）：“dental chews”〔7 条，最佳第 30〕；78（用户，2023/05/22 (Mon) 07:04）：“dental chews”〔7 条，最佳第 8〕；80（用户，2023/05/22 (Mon) 07:04）：“flea and tick collar”〔2 条，最佳第 2〕；294（用户，2023/05/26 (Fri) 02:01）：“food bowl”〔2 条，最佳第 5〕。历史 493 条，估算近期从 471 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有词组命中落在各词组路估算前 16 名之外，需核融合前截断。 建议：按缺失事实预留候选；按独立事件核对数量和覆盖。

**标注外竞争示例**：81（“and flea and tick collar”〔1 条，最佳第 1〕），不预判其是否无关：We can add the flea and tick collar to the list of one-time expenses. **Recurring expenses:** 1. Grain-free kibble: $50/month 2. Dental chews: … e expenses to get a more accurate picture of your annual or quarterly expenses. But for now, the monthly average remains the same.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 86b68151 · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 18:56）：Where did I buy my new bookshelf from?

**参考**：IKEA

**怎样答、有何陷阱**：用户明确说新书架来自 IKEA；整理书籍只是用途，不能从后续阅读话题推成购自书店。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L220) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/86b68151.json) · 357（用户，2023/05/28 (Sun) 00:00）：“new bookshelf”〔5 条，最佳第 5〕。历史 485 条，估算近期从 461 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：核对主体与所问属性。

**标注外竞争示例**：356（“new bookshelf”〔5 条，最佳第 1〕），不预判其是否无关：That sounds like a great rearrangement! Swapping the couch and armchair can make a big impact on the layout and flow of the room. And congratulat … ntaneous decision? And how do you like the new bookshelf? Is it a specific style or material that you've been wanting for a while?

**旧记录**（非本版）：20261217/on 对；20261217/off 对；20261220/on 对。本版最终召回、回答及判分均未实测。
