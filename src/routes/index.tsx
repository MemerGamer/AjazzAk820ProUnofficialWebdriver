import { createFileRoute } from '@tanstack/react-router'
import { Configurator } from '../components/Configurator'

const URL = 'https://ajazz-ak820-pro-web.kovacsbalinthunor.com/'
const TITLE = 'Ajazz AK820 Pro — Unofficial WebHID Configurator'
const SHARE_ALT = 'The configurator with a preview of the keyboard lighting'
const DESCRIPTION =
  'Set the clock, RGB lighting and sleep timer of the Ajazz AK820 Pro keyboard in your browser, by cable or 2.4 GHz dongle. Nothing to install.'

export const Route = createFileRoute('/')({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: 'description', content: DESCRIPTION },
      { property: 'og:type', content: 'website' },
      { property: 'og:url', content: URL },
      { property: 'og:title', content: TITLE },
      { property: 'og:description', content: DESCRIPTION },
      { property: 'og:image', content: `${URL}share.png` },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      { property: 'og:image:alt', content: SHARE_ALT },
      { name: 'twitter:card', content: 'summary_large_image' },
    ],
    links: [{ rel: 'canonical', href: URL }],
  }),
  component: Home,
})

function Home() {
  return (
    <main className="min-h-screen bg-slate-950 text-slate-100">
      <Configurator />
    </main>
  )
}
