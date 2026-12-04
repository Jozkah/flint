// The Home screen's "Install Flint" card. Shown only where installing is one
// tap (Chrome's dialog) or the Share menu (iOS), until it is dismissed or the
// app is installed. Settings > Install app stays for later.
import { I } from './icons'
import { FlintMark } from './bits'
import { go, toast } from '../state/app'
import { dismissInstallBanner, promptInstall, useInstallBanner, useInstallMode } from '../state/install'
import { shellInvoke } from '../shell'
import { t } from '../i18n'

export function InstallBanner() {
  const shows = useInstallBanner()
  const mode = useInstallMode()
  // The native iOS shell is already an app.
  if (!shows || shellInvoke() !== null) return null
  const install = async () => {
    try {
      if (await promptInstall()) toast(t('install.done'))
    } catch {
      toast(t('install.failed'))
    }
  }
  return (
    <div className="instbanner" role="region" aria-label={t('install.button')} data-testid="install-banner">
      <FlintMark size={32} />
      <span className="txt">
        <b>{t('install.button')}</b>
        <small>{mode === 'ios' ? t('install.banner.ios') : t('install.banner.prompt')}</small>
      </span>
      {mode === 'prompt' ? (
        <button type="button" className="btn sm pri" onClick={() => void install()} data-testid="install-banner-go">
          {t('install.banner.install')}
        </button>
      ) : (
        <button type="button" className="btn sm" onClick={() => go({ name: 'settings-sub', sub: 'install' })}>
          {t('install.banner.how')}
        </button>
      )}
      <button type="button" className="ib" onClick={dismissInstallBanner} aria-label={t('install.banner.dismiss')} data-testid="install-banner-dismiss">
        <I n="x" size={14} />
      </button>
    </div>
  )
}
