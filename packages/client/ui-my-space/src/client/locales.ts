/** Labels for the sidebar action and its new-tab hint. */
export const zh = {
  label: '我的空间',
  hint: '在新标签页查看和复制我的专属链接',
}

/** English labels must cover the same actions as the Chinese dictionary. */
export const en = {
  label: 'My space',
  hint: 'View and copy my personal link in a new tab',
} satisfies Record<keyof typeof zh, string>
