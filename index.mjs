import { createPlugin } from './src/plugin.mjs'
import { pluginOptions } from './src/options.mjs'
import { createUAPlugin, createUASite } from './src/ua-plugin.mjs'

export default async function UAProPlugin(input, options) {
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) throw new TypeError('Plugin options must be an object')
  return createUAPlugin(input, options)
}
export const UAProSite1 = async (input, options) => createUASite(input, options, 0)
export const UAProSite2 = async (input, options) => createUASite(input, options, 1)
export const UAProSite3 = async (input, options) => createUASite(input, options, 2)
export const UAProSite4 = async (input, options) => createUASite(input, options, 3)
export const UAProSite5 = async (input, options) => createUASite(input, options, 4)
export const UAProSite6 = async (input, options) => createUASite(input, options, 5)
export const UAProSite7 = async (input, options) => createUASite(input, options, 6)
export const UAProSite8 = async (input, options) => createUASite(input, options, 7)
export const UAProSite9 = async (input, options) => createUASite(input, options, 8)
export const UAProSite10 = async (input, options) => createUASite(input, options, 9)
export const UAProSite11 = async (input, options) => createUASite(input, options, 10)
export const UAProSite12 = async (input, options) => createUASite(input, options, 11)
export const UAProSite13 = async (input, options) => createUASite(input, options, 12)
export const UAProSite14 = async (input, options) => createUASite(input, options, 13)
export const UAProSite15 = async (input, options) => createUASite(input, options, 14)
export const UAProSite16 = async (input, options) => createUASite(input, options, 15)
export const UAProSite17 = async (input, options) => createUASite(input, options, 16)
export const UAProSite18 = async (input, options) => createUASite(input, options, 17)
export const UAProSite19 = async (input, options) => createUASite(input, options, 18)
export const UAProSite20 = async (input, options) => createUASite(input, options, 19)
export const UAProSite21 = async (input, options) => createUASite(input, options, 20)
export const UAProSite22 = async (input, options) => createUASite(input, options, 21)
export const UAProSite23 = async (input, options) => createUASite(input, options, 22)
export const UAProSite24 = async (input, options) => createUASite(input, options, 23)
export const UAProSite25 = async (input, options) => createUASite(input, options, 24)
export const UAProSite26 = async (input, options) => createUASite(input, options, 25)
export const UAProSite27 = async (input, options) => createUASite(input, options, 26)
export const UAProSite28 = async (input, options) => createUASite(input, options, 27)
export const UAProSite29 = async (input, options) => createUASite(input, options, 28)
export const UAProSite30 = async (input, options) => createUASite(input, options, 29)
export const UAProSite31 = async (input, options) => createUASite(input, options, 30)
export const UAProSite32 = async (input, options) => createUASite(input, options, 31)

// The host calls every exported function; helpers therefore live on an object.
export const _internal = Object.freeze({ createPlugin, pluginOptions, createUAPlugin, createUASite })
