# 逐题核对 · 第 23 组

[返回题号索引](catalog.md) · [口径及限制](../method.md)。编号从 0 起；名次为条件估计，不是最终召回。原文与逐路名次见同题 [完整记录](review.jsonl)。

## 86f00804 · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 18:40）：What book am I currently reading?

**参考**：The Seven Husbands of Evelyn Hugo

**怎样答、有何陷阱**：用户说正在读得入迷的是《The Seven Husbands of Evelyn Hugo》；“devouring”在这里指热读，而非已读完或计划阅读。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L221) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/86f00804.json) · 108（用户，2023/05/23 (Tue) 11:27）：仅主题词 currently, reading。历史 503 条，估算近期从 457 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；核对主体与所问属性。

**标注外竞争示例**：337（“i currently”〔1 条，最佳第 1〕），不预判其是否无关：I'm planning to host the event in the same city where I currently live, which is not too far from my hometown where I grew up. Speaking of which, … college reunion, I'm thinking of a casual, indoor setting with a private room, and our budget is around $500 for the venue rental.

**旧记录**（非本版）：20261217/on 错（待确认）；20261217/off 对；20261220/on 错。本版最终召回、回答及判分均未实测。

## 8752c811 · 助手 · 普通判分

**问题**（2023/05/30 (Tue) 21:25）：I remember you provided a list of 100 prompt parameters that I can specify to influence your output. Can you remind me what was the 27th parameter on that list?

**参考**：The 27th parameter was 'Sound effects (e.g., ambient, diegetic, non-diegetic, etc.)'.

**怎样答、有何陷阱**：百项清单第 27 项是 Sound effects，保留 ambient、diegetic、non-diegetic 等示例；长文需保留编号。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L222) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/8752c811.json) · 121（助手，2023/05/22 (Mon) 18:23）：“can specify to influence”〔1 条，最佳第 2〕。历史 493 条，估算近期从 471 起；所列近期内编号：无。

**条件判断**：即使准入，首尾摘录也丢掉关键短语 Sound effects，只取该记录不足以复原答案。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。需核对摘录位置与总字节，记录入选不代表答案句可见。 助手消息还需先通过执行准入。建议：按来源读回中段并核实原句；围绕答案所需字段选摘；核对主体与所问属性。

**标注外竞争示例**：324（“a list of”〔3 条，最佳第 3〕），不预判其是否无关：I'm happy to help, but I'm a large language model, I don't have the ability to keep track of your personal shopping history or know which mall yo … of the mall or the city/state where it's located? That way, I can give you a list of restaurants near the H&M store at that mall.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 87f22b4a · 多会话 · 普通判分

**问题**（2023/05/30 (Tue) 09:50）：How much have I made from selling eggs this month?

**参考**：$120

**怎样答、有何陷阱**：当月售40打，每打3美元，按统一售价共120美元；数量与单价都按打计，无须换算成枚。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L223) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/87f22b4a.json) · 132（用户，2023/05/22 (Mon) 07:16）：仅主题词 eggs, month；352（用户，2023/05/26 (Fri) 10:45）：仅主题词 eggs, selling。历史 474 条，估算近期从 438 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；按独立事件核对数量和覆盖。

**标注外竞争示例**：136（“this month”〔1 条，最佳第 1〕），不预判其是否无关：I'd like to add my feed costs to the template. Can you tell me where I should record the $150 I spent on chicken feed and the $250 I spent on goat feed this month?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 88432d0a · 多会话 · 普通判分

**问题**（2023/05/30 (Tue) 23:45）：How many times did I bake something in the past two weeks?

**参考**：4

**怎样答、有何陷阱**：酸面包、全麦法棍、饼干和巧克力蛋糕各一次，共4次；失败的尝试也计，计划烤的意式面包不计。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L224) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/88432d0a.json) · 98（用户，2023/05/21 (Sun) 11:48）：未见直接词组或主题词；239（用户，2023/05/24 (Wed) 01:03）：未见直接词组或主题词；395（用户，2023/05/28 (Sun) 08:55）：仅主题词 bake, baking, time；417（用户，2023/05/30 (Tue) 01:31）：仅主题词 baked。历史 479 条，估算近期从 447 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。部分较早的消息缺直接词面入口，单靠相同分类不足以挽回。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：从同段已命中的事实查关联来源；保留单词补充及其来源；按独立事件核对数量和覆盖。

**标注外竞争示例**：110（“in the past”〔2 条，最佳第 1〕），不预判其是否无关：Session Date: 2023/05/21 (Sun) 13:10 I'm looking for some book recommendations. I've been trying to read more regularly and just finished listeni … ok in the past month, "Sapiens: A Brief History of Humankind" by Yuval Noah Harari. Can you suggest some similar books or authors?

**旧记录**（非本版）：20261217/on 错；20261217/off 错；20261220/on 错。本版最终召回、回答及判分均未实测。

## 88432d0a_abs · 多会话 · 拒答判分

**问题**（2023/05/30 (Tue) 23:40）：How many times did I bake egg tarts in the past two weeks?

**参考**：The information provided is not enough. You did not mention baking egg tarts.

**怎样答、有何陷阱**：做过巧克力蛋糕和饼干，讨论过水果挞，并非做过蛋挞。近两周烤蛋挞的次数未给出，不能把其他烘焙都算进去。 说明已知事实与所问前提的差别，指出缺项，不作无依据推断。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L225) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/88432d0a_abs.json) · 24（用户，2023/05/20 (Sat) 16:25）：仅主题词 baked；26（用户，2023/05/20 (Sat) 16:25）：仅主题词 tart；407（用户，2023/05/28 (Sun) 20:13）：仅主题词 bake, baking, time。历史 510 条，估算近期从 484 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；核对所问前提及缺失项。

**标注外竞争示例**：294（“the past two weeks”〔2 条，最佳第 1〕），不预判其是否无关：I'll give Coffee Mate a try, thanks! I've had it before and it's not bad. Do you have any tips on how to make my morning commute more comfortable? I've been standing for the entire ride for the past two weeks, and it's been exhausting.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 89527b6b · 助手 · 普通判分

**问题**（2023/05/30 (Tue) 23:39）：I'm going back to our previous conversation about the children's book on dinosaurs. Can you remind me what color was the scaly body of the Plesiosaur in the image?

**参考**：The Plesiosaur had a blue scaly body.

**怎样答、有何陷阱**：蛇颈龙身体鳞片是蓝色，不将海水或背景鱼的颜色错配给它。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L226) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/89527b6b.json) · 179（助手，2023/05/23 (Tue) 06:44）：“scaly body”〔1 条，最佳第 3〕。历史 467 条，估算近期从 436 起；所列近期内编号：无。

**条件判断**：即使准入，首尾摘录也丢掉关键短语 blue scaly，只取该记录不足以复原答案。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。需核对摘录位置与总字节，记录入选不代表答案句可见。 助手消息还需先通过执行准入。建议：按来源读回中段并核实原句；围绕答案所需字段选摘；核对主体与所问属性。

**标注外竞争示例**：15（“i m going”〔1 条，最佳第 2〕），不预判其是否无关：It sounds like you're looking for a mix of smaller, more intimate venues and possibly some community-driven events. Since you mentioned the Outdo … logs to stay up-to-date on upcoming concerts and events in your area. Good luck, and I hope you discover some new favorite venues!

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 8979f9ec · 多会话 · 普通判分

**问题**（2023/05/30 (Tue) 21:03）：What is the total number of lunch meals I got from the chicken fajitas and lentil soup?

**参考**：8 meals

**怎样答、有何陷阱**：鸡肉法士达吃到第三餐已吃完，扁豆汤供5顿午餐，按前三顿也是午餐得8顿；第三餐不是额外一顿。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L227) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/8979f9ec.json) · 223（用户，2023/05/24 (Wed) 20:19）：“i got from”〔2 条，最佳第 1〕；317（用户，2023/05/26 (Fri) 23:55）：“lentil soup”〔4 条，最佳第 10〕。历史 469 条，估算近期从 445 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：按独立事件核对数量和覆盖。

**标注外竞争示例**：357（“i got from the”〔1 条，最佳第 1〕），不预判其是否无关：I'm planning to use some of the companion plants you suggested around my tomatoes. I also have some basil seeds that I got from the local nursery. Can you tell me how deep and how far apart I should plant them?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 89941a93 · 更新 · 更新判分

**问题**（2023/10/27 (Fri) 13:00）：How many bikes do I currently own?

**参考**：4

**怎样答、有何陷阱**：原有公路车、山地车、通勤车，后购混合型自行车（hybrid bike），合计 4 辆。307 两次重复总数只算一次。 说明在所问时点适用的值；若并列旧值，明确区分。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L228) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/89941a93.json) · 79（用户，2023/02/22 (Wed) 20:54）：仅主题词 bike, bikes；307（用户，2023/10/10 (Tue) 01:12）：仅主题词 bike, bikes。历史 528 条，估算近期从 508 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；确认对象、有效期和更新方向。

**标注外竞争示例**：81（“i currently”〔1 条，最佳第 1〕），不预判其是否无关：I'm planning to use my road bike for the century ride, and I've been using it for long rides on the weekends. I've also been using my mountain bike for trail rides and my commuter bike for daily commutes. By the way, I currently have three bikes, and I'm wondering if that's too many.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 89941a94 · 更新 · 更新判分

**问题**（2023/06/21 (Wed) 02:24）：Before I purchased the gravel bike, do I have other bikes in addition to my mountain bike and my commuter bike?

**参考**：Yes. (You have a road bike too.)

**怎样答、有何陷阱**：早期明确有三辆，除山地和通勤车还有公路车，应答有。501 新购的是 hybrid bike，不能据此证实题干所称的 gravel bike。 说明在所问时点适用的值；若并列旧值，明确区分。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L229) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/89941a94.json) · 336（用户，2023/05/25 (Thu) 15:36）：“mountain bike and”〔1 条，最佳第 2〕；338（用户，2023/05/25 (Thu) 15:36）：“and my commuter bike”〔1 条，最佳第 1〕；501（用户，2023/05/28 (Sun) 13:41）：“commuter bike”〔4 条，最佳第 3〕。历史 523 条，估算近期从 485 起；所列近期内编号：501。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：确认对象、有效期和更新方向。

**标注外竞争示例**：465（“do i”〔1 条，最佳第 4〕），不预判其是否无关：I've been trying to get more sleep, but it's hard when I have so much to do. I've been thinking about taking online courses to upskill and stay relevant in my industry, and it's been taking up a lot of my time. Do you have any tips on how to prioritize my time more effectively?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 8a137a7f · 用户 · 普通判分

**问题**（2023/05/30 (Tue) 14:18）：What type of bulb did I replace in my bedside lamp?

**参考**：Philips LED bulb

**怎样答、有何陷阱**：两处原话都说床头灯在用 Philips LED 灯泡。参考把它当作换上的灯泡；旧灯泡型号没有说明，厨房拟换的智能灯也不是答案。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L230) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/8a137a7f.json) · 81（用户，2023/05/22 (Mon) 10:10）：“in my bedside lamp”〔2 条，最佳第 2〕；89（用户，2023/05/22 (Mon) 10:10）：“in my bedside lamp”〔2 条，最佳第 1〕。历史 512 条，估算近期从 491 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：核对主体与所问属性。

**标注外竞争示例**：250（“what type of”〔1 条，最佳第 3〕），不预判其是否无关：Beekeeping is a fascinating and rewarding hobby that can also be a valuable addition to your farm. I'd be happy to help you find beekeeping cours … urses and resources. They may be able to provide valuable insights and recommendations. Let me know how I can assist you further!

**旧记录**（非本版）：20261217/on 对；20261217/off 对；20261220/on 错。本版最终召回、回答及判分均未实测。
