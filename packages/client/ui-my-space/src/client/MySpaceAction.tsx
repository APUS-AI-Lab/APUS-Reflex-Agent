import { IconUserOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import clsx from 'clsx'
import css from './MySpaceAction.module.css'

type Props = PropsRuntime<'sidebar.footer.action'> & PropsLocale<'mySpace'>

/** The gateway resolves the current browser's space without exposing its cookie to the plugin.
 * @param props - Sidebar width and localized labels.
 * @returns A labeled row or a compact rail button.
 */
export function MySpaceAction({ wide, t }: Props) {
  return (
    <Tooltip label={t('hint')} side={wide ? 'top' : 'right'} portal>
      <button
        type="button"
        className={clsx(css.action, !wide && css.rail)}
        aria-label={t('label')}
        aria-description={t('hint')}
        onClick={() => { window.open('/spaces', '_blank', 'noopener,noreferrer') }}
      >
        <IconUserOutlineRegular size={wide ? 16 : 18} />
        {wide && <span className={css.label}>{t('label')}</span>}
      </button>
    </Tooltip>
  )
}
