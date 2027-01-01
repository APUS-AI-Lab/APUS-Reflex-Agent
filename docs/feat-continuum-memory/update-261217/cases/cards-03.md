# 逐题核对 · 第 3 组

[返回题号索引](catalog.md) · [口径及限制](../method.md)。编号从 0 起；名次为条件估计，不是最终召回。原文与逐路名次见同题 [完整记录](review.jsonl)。

## 09ba9854_abs · 多会话 · 拒答判分

**问题**（2023/05/30 (Tue) 22:56）：How much will I save by taking the bus from the airport to my hotel instead of a taxi?

**参考**：The information provided is not enough. You did not mention how much will the bus take.

**怎样答、有何陷阱**：用户说出租车约 60 美元，10 美元指火车。助手分别估计大巴约 10–20 美元或到新宿站约 29 美元，非用户确认的同程到店车费；实际差额无法确定。 说明已知事实与所问前提的差别，指出缺项，不作无依据推断。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L21) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/09ba9854_abs.json) · 52（用户，2023/05/20 (Sat) 15:31）：“from the airport to my hotel”〔3 条，最佳第 2〕；53（助手，2023/05/20 (Sat) 15:31）：“from the airport to”〔9 条，最佳第 5〕；329（助手，2023/05/26 (Fri) 01:16）：“taking the”〔4 条，最佳第 35〕；332（用户，2023/05/26 (Fri) 01:16）：“to my hotel”〔5 条，最佳第 5〕。历史 513 条，估算近期从 487 起；所列近期内编号：无。

**条件判断**：助手消息必须先通过执行事实准入，不能仅凭回放完成认定已入库。有词组命中落在各词组路估算前 16 名之外，需核融合前截断。需核对摘录位置与总字节，记录入选不代表答案句可见。 建议：区分历史说法与已执行事实，核准入及原句；按缺失事实预留候选；围绕答案所需字段选摘；核对所问前提及缺失项。

**标注外竞争示例**：330（“from the airport to my hotel”〔3 条，最佳第 1〕），不预判其是否无关：I was thinking of taking the train from the airport to my hotel, my friend told me it's only around $10.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 错；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 09d032c9 · 偏好 · 偏好判分

**问题**（2023/05/30 (Tue) 16:42）：I've been having trouble with the battery life on my phone lately. Any tips?

**参考**：The user would prefer responses that build upon their previous mention of purchasing a portable power bank, such as suggestions on how to optimize its use, like ensuring it's fully charged before use. They might also appreciate tips on utilizing battery-saving features on their phone. The user may not prefer responses that suggest alternative solutions or unrelated advice.

**怎样答、有何陷阱**：用户已经有新充电宝和无线充电板。续航建议可先说出门前充满充电宝、带好线，再建议开启省电模式；只让其另买一个会忽略已有设备。 把回忆到的约束用于具体推荐，不只复述背景。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L22) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/09d032c9.json) · 294（用户，2023/05/27 (Sat) 05:53）：未见直接词组或主题词。历史 481 条，估算近期从 457 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。部分较早的消息缺直接词面入口，单靠相同分类不足以挽回。 建议：从同段已命中的事实查关联来源；将限制落实到建议中。

**标注外竞争示例**：73（“i ve been”〔39 条，最佳第 1〕），不预判其是否无关：I'm excited to try out these recipes and experiment with cashew cheese powder. I've been wanting to perfect my vegan mac and cheese recipe, and I … lanning? I've started meal prepping on Sundays to make my weekdays easier, but I'm always looking for ways to optimize my process.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 错；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 0a34ad58 · 偏好 · 偏好判分

**问题**（2023/05/30 (Tue) 22:40）：I’m a bit anxious about getting around Tokyo. Do you have any helpful tips?

**参考**：The user would prefer responses that utilize their existing resources, such as their Suica card and TripIt app, to provide personalized tips for navigating Tokyo's public transportation. They might not prefer general tips or recommendations that do not take into account their prior preparations.

**怎样答、有何陷阱**：用户已拿到 Suica 并下载 TripIt。可建议提前在 TripIt 整理集合点和时间、查好换乘、用 Suica 在适用车站刷卡进出，别再让用户从办卡开始。 把回忆到的约束用于具体推荐，不只复述背景。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L23) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0a34ad58.json) · 134（用户，2023/05/22 (Mon) 23:46）：仅主题词 get；138（用户，2023/05/22 (Mon) 23:46）：仅主题词 get。历史 485 条，估算近期从 463 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；将限制落实到建议中。

**标注外竞争示例**：248（“do you have any”〔56 条，最佳第 1〕），不预判其是否无关：It's great to know that I have options when it comes to buying sustainably-sourced products. Do you have any recommendations for chocolate brands that use sustainably-sourced cocoa? I have a bit of a sweet tooth!

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 0a995998 · 多会话 · 普通判分

**问题**（2023/02/15 (Wed) 23:50）：How many items of clothing do I need to pick up or return from a store?

**参考**：3

**怎样答、有何陷阱**：干洗西装外套和待取的换码靴子；两段均说2月5日购于Zara，像同一次换货。按单只靴子算共3件，按套计只有2件，参考数存在计量歧义。 答出完整事实或全部必要步骤，不能只给部分信息。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L24) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0a995998.json) · 130（用户，2023/02/15 (Wed) 06:30）：“pick up”〔8 条，最佳第 18〕；218（用户，2023/02/15 (Wed) 11:13）：“i need to”〔8 条，最佳第 5〕；350（用户，2023/02/15 (Wed) 16:19）：“i need to pick up or return”〔1 条，最佳第 1〕。历史 484 条，估算近期从 462 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有词组命中落在各词组路估算前 16 名之外，需核融合前截断。 建议：按缺失事实预留候选；按独立事件核对数量和覆盖。

**标注外竞争示例**：353（“to pick up or return”〔3 条，最佳第 2〕），不预判其是否无关：That's a great idea! Using a notes app on your phone is a simple and effective way to keep track of your pickups and returns. It's always accessi … ng more organized and intentional with your time. Keep it up, and you'll be a pro at managing your pickups and returns in no time!

**旧记录**（非本版）：20261217/on 错；20261217/off 错；20261220/on 错。本版最终召回、回答及判分均未实测。

## 0bb5a684 · 时间 · 时间判分

**问题**（2023/01/13 (Fri) 12:09）：How many days before the team meeting I was preparing for did I attend the workshop on 'Effective Communication in the Workplace'?

**参考**：7 days. 8 days (including the last day) is also acceptable.

**怎样答、有何陷阱**：1月10日研讨会比计划中的1月17日团队会议早7天，含首尾8天。提问当天尚未开会，且222的会话时刻晚于提问，若按记录时刻硬过滤会丢终点。 给出事件锚点及正确日期、顺序或间隔；数量容差不替代正确时点。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L25) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0bb5a684.json) · 62（用户，2023/01/13 (Fri) 01:02）：“workshop on effective communication in the workplace”〔5 条，最佳第 1〕；222（用户，2023/01/13 (Fri) 13:59）：“preparing for”〔2 条，最佳第 7〕。历史 463 条，估算近期从 431 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。注意会话时间晚于提问；先区分陈述时间与事实时间。 建议：绑定原会话日期后核算端点。

**标注外竞争示例**：67（“the workshop on effective communication in the workplace”〔2 条，最佳第 1〕），不预判其是否无关：The workshop on "Effective Communication in the Workplace" seems to have been a great investment! I'm happy to help you with tools and software … on the message you want to convey. Good luck with your presentation, and I hope your team is impressed with your newfound skills!

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 0bc8ad92 · 时间 · 时间判分

**问题**（2023/03/25 (Sat) 17:18）：How many months have passed since I last visited a museum with a friend?

**参考**：5

**怎样答、有何陷阱**：与朋友同去的是去年10月22日科学博物馆，至3月25日满5个月；1月讲座未述同伴，2月同行者是父亲，不能用最近一次参观替代。 给出事件锚点及正确日期、顺序或间隔；数量容差不替代正确时点。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L26) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0bc8ad92.json) · 97（用户，2022/10/22 (Sat) 18:38）：“with a friend”〔1 条，最佳第 1〕；115（用户，2023/01/11 (Wed) 10:24）：仅主题词 month, museum；258（用户，2023/02/18 (Sat) 04:22）：仅主题词 museum。历史 443 条，估算近期从 418 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；绑定原会话日期后核算端点。

**标注外竞争示例**：371（“since i”〔2 条，最佳第 3〕），不预判其是否无关：I like the suggestions, especially Radiolab since I've already started listening to it. I've been thinking of exploring more podcasts that focus on storytelling. Do you have any recommendations for podcasts that are more focused on narrative storytelling, similar to Radiolab?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 0bc8ad93 · 时间 · 时间判分

**问题**（2023/03/11 (Sat) 05:28）：I mentioned visiting a museum two months ago. Did I visit with a friend or not?

**参考**：No, you did not visit with a friend.

**怎样答、有何陷阱**：3月11日回推两个月是1月的历史博物馆讲座；10月科学馆才明确有朋友同行，2月是父亲。参考答否，但1月原文仅未提朋友，不足以断言独行。 给出事件锚点及正确日期、顺序或间隔；数量容差不替代正确时点。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L27) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0bc8ad93.json) · 108（用户，2023/01/11 (Wed) 06:16）：仅主题词 month, museum, visiting；72（用户，2022/10/22 (Sat) 23:02）：“with a friend”〔3 条，最佳第 2〕；206（用户，2023/02/18 (Sat) 00:56）：仅主题词 museum。历史 486 条，估算近期从 458 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。有消息须靠主题词等补充线索竞争，不能只靠七路词组。 建议：保留单词补充及其来源；绑定原会话日期后核算端点。

**标注外竞争示例**：412（“with a friend or”〔1 条，最佳第 1〕），不预判其是否无关：A great goal! Meditation can be a powerful tool for improving mental clarity, reducing stress, and increasing focus. Don't worry, it's normal to … ing. How do you plan to start your meditation practice, and what's the biggest challenge you think you'll face in sticking to it?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 0db4c65d · 时间 · 时间判分

**问题**（2023/02/10 (Fri) 18:44）：How many days had passed since I finished reading 'The Seven Husbands of Evelyn Hugo' when I attended the book reading event at the local library, where the author of 'The Silent Patient' is discussing her latest thriller novel?

**参考**：18 days. 19 days (including the last day) is also acceptable.

**怎样答、有何陷阱**：12月28日至1月15日相隔18天，含首尾19天。首条只说结束读书会讨论，书名还写成 EvelynAGO；把讨论日当作读完日是参考答案的额外假设。 给出事件锚点及正确日期、顺序或间隔；数量容差不替代正确时点。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L28) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0db4c65d.json) · 298（用户，2022/12/28 (Wed) 06:50）：“the seven husbands of”〔2 条，最佳第 3〕；418（用户，2023/01/15 (Sun) 08:32）：“book reading event at the local library”〔1 条，最佳第 1〕。历史 462 条，估算近期从 430 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：绑定原会话日期后核算端点。

**标注外竞争示例**：300（“finished reading”〔2 条，最佳第 5〕），不预判其是否无关：Since I just finished reading this Taylor Jenkins Reid book today, I'll definitely check some of these out later today. I've been reading a lot l … to keep track of what I've read and my thoughts on each book. Do you have any tips on how to make the most out of a book journal?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 0ddfec37 · 更新 · 更新判分

**问题**（2024/01/08 (Mon) 09:27）：How many autographed baseballs have I added to my collection in the first three months of collection?

**参考**：15

**怎样答、有何陷阱**：197 把 15 个签名球明确限定在开始收藏后的三个月，316 的 20 个讲的是后来几个月。问首三个月，应答 15。 说明在所问时点适用的值；若并列旧值，明确区分。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L29) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0ddfec37.json) · 197（用户，2023/07/11 (Tue) 14:38）：“to my collection”〔4 条，最佳第 1〕；316（用户，2023/12/30 (Sat) 02:28）：“to my collection in the”〔1 条，最佳第 1〕。历史 483 条，估算近期从 449 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：确认对象、有效期和更新方向。

**标注外竞争示例**：324（“to my collection”〔4 条，最佳第 2〕），不预判其是否无关：I'm thinking of selling some of my autographed baseballs to make room for new additions to my collection. Do you know of any good resources for determining their value and potentially selling them?

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。

## 0ddfec37_abs · 更新 · 拒答判分

**问题**（2023/06/07 (Wed) 08:31）：How many autographed football have I added to my collection in the first three months of collection?

**参考**：The information provided is not enough. You mentioned collecting autographed baseball but not football.

**怎样答、有何陷阱**：首三个月的 15 个和后来的 20 个都是签名棒球。没有签名橄榄球的数量，不能只因时间范围一致就答 15。 说明已知事实与所问前提的差别，指出缺项，不作无依据推断。

**核对原文及可检索线索**：[逐条原文](review.jsonl#L30) · [源文件](../../../../../../../Data/ContinueMemory/longmemeval/cases/0ddfec37_abs.json) · 168（用户，2023/05/20 (Sat) 06:42）：“to my collection”〔4 条，最佳第 1〕；377（用户，2023/05/22 (Mon) 00:21）：“to my collection in the”〔1 条，最佳第 1〕。历史 447 条，估算近期从 412 起；所列近期内编号：无。

**条件判断**：所列均为用户原话，按评测配置先存正文；分类缺失不等于丢失正文。近期范围外的每条核对消息都至少有一种词组匹配的估算名次在前 16，仍需通过融合、逐条判定和摘录。 建议：核对所问前提及缺失项。

**标注外竞争示例**：141（“in the first”〔1 条，最佳第 5〕），不预判其是否无关：Recap of Sales Call Transcript Part 1 (0-10m9s): In the first 10 minutes of the sales call, Matt Brown, an account executive from Fellow, introd … agreed to send over the necessary security documentation, integration information, and an NDA as a follow-up to the conversation.

**旧记录**（非本版）：20261217/on 缺分；20261217/off 对；20261220/on 无行。本版最终召回、回答及判分均未实测。
