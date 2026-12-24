import { getKeys } from '../lib/keyboard-layout'
import { buildMusicKeys } from '../lib/music-engine'

export const MUSIC_KEYS_FOR_TEST = buildMusicKeys(getKeys())
