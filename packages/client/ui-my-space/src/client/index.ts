/** A sidebar entry for deployments with a same-origin personal space gateway. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { MySpaceAction } from './MySpaceAction.tsx'
import { en, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Personal space navigation. */
    mySpace: keyof typeof zh
  }
}

/** Services used to contribute a localized sidebar action. */
export const inject = ['slots', 'locale']

/** Attach the action for each lifetime of the sidebar footer.
 * @param ctx - Client plugin context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('mySpace', { zh, en }), 'ui-my-space: dictionaries')
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'my-space',
    locale: 'mySpace',
    order: 100,
  }, MySpaceAction))
}
