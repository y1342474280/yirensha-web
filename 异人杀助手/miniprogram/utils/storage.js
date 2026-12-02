// utils/storage.js - 本地存储工具

const STORAGE_KEYS = {
  COLLECTED_CARDS: 'collectedCards',
  COLLECTED_HEROES: 'collectedHeroes',
  REFEREE_STATE: 'refereeState'
}

// ========== 卡牌收藏 ==========
function getCollectedCards() {
  return wx.getStorageSync(STORAGE_KEYS.COLLECTED_CARDS) || []
}

function isCardCollected(cardId) {
  const list = getCollectedCards()
  return list.includes(cardId)
}

function toggleCardCollect(cardId) {
  const list = getCollectedCards()
  const idx = list.indexOf(cardId)
  if (idx > -1) {
    list.splice(idx, 1)
  } else {
    list.push(cardId)
  }
  wx.setStorageSync(STORAGE_KEYS.COLLECTED_CARDS, list)
  return idx === -1
}

// ========== 英雄收藏 ==========
function getCollectedHeroes() {
  return wx.getStorageSync(STORAGE_KEYS.COLLECTED_HEROES) || []
}

function isHeroCollected(heroId) {
  const list = getCollectedHeroes()
  return list.includes(heroId)
}

function toggleHeroCollect(heroId) {
  const list = getCollectedHeroes()
  const idx = list.indexOf(heroId)
  if (idx > -1) {
    list.splice(idx, 1)
  } else {
    list.push(heroId)
  }
  wx.setStorageSync(STORAGE_KEYS.COLLECTED_HEROES, list)
  return idx === -1
}

// ========== 卡组管理 ==========
const DECKS_KEY = 'cardDecks'

function getDecks() {
  return wx.getStorageSync(DECKS_KEY) || []
}

function getDeck(id) {
  var decks = getDecks()
  return decks.find(function (d) { return d.id === id }) || null
}

function saveDeck(deck) {
  var decks = getDecks()
  var idx = decks.findIndex(function (d) { return d.id === deck.id })
  if (idx > -1) {
    decks[idx] = deck
  } else {
    decks.push(deck)
  }
  wx.setStorageSync(DECKS_KEY, decks)
}

function deleteDeck(id) {
  var decks = getDecks()
  decks = decks.filter(function (d) { return d.id !== id })
  wx.setStorageSync(DECKS_KEY, decks)
}

// ========== 裁判模式存档 ==========
function getRefereeState() {
  return wx.getStorageSync(STORAGE_KEYS.REFEREE_STATE) || null
}

function saveRefereeState(state) {
  wx.setStorageSync(STORAGE_KEYS.REFEREE_STATE, state)
}

function clearRefereeState() {
  wx.removeStorageSync(STORAGE_KEYS.REFEREE_STATE)
}

module.exports = {
  getCollectedCards,
  isCardCollected,
  toggleCardCollect,
  getCollectedHeroes,
  isHeroCollected,
  toggleHeroCollect,
  getDecks,
  getDeck,
  saveDeck,
  deleteDeck,
  getRefereeState,
  saveRefereeState,
  clearRefereeState
}
