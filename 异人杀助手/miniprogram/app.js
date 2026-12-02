// app.js - 异人杀助手 全局逻辑
App({
  globalData: {
    // 收藏的卡牌ID列表
    collectedCards: [],
    // 收藏的英雄ID列表
    collectedHeroes: [],
    // 裁判模式状态（持久化）
    refereeState: null
  },

  onLaunch() {
    // 初始化收藏数据
    this.loadCollections()
    // 加载裁判模式存档
    this.loadRefereeState()
  },

  // ========== 收藏管理 ==========
  loadCollections() {
    this.globalData.collectedCards = wx.getStorageSync('collectedCards') || []
    this.globalData.collectedHeroes = wx.getStorageSync('collectedHeroes') || []
  },

  toggleCollectCard(cardId) {
    const list = this.globalData.collectedCards
    const idx = list.indexOf(cardId)
    if (idx > -1) {
      list.splice(idx, 1)
    } else {
      list.push(cardId)
    }
    wx.setStorageSync('collectedCards', list)
    return idx === -1
  },

  toggleCollectHero(heroId) {
    const list = this.globalData.collectedHeroes
    const idx = list.indexOf(heroId)
    if (idx > -1) {
      list.splice(idx, 1)
    } else {
      list.push(heroId)
    }
    wx.setStorageSync('collectedHeroes', list)
    return idx === -1
  },

  isCardCollected(cardId) {
    return this.globalData.collectedCards.includes(cardId)
  },

  isHeroCollected(heroId) {
    return this.globalData.collectedHeroes.includes(heroId)
  },

  // ========== 裁判模式存档 ==========
  loadRefereeState() {
    this.globalData.refereeState = wx.getStorageSync('refereeState') || null
  },

  saveRefereeState(state) {
    this.globalData.refereeState = state
    wx.setStorageSync('refereeState', state)
  },

  clearRefereeState() {
    this.globalData.refereeState = null
    wx.removeStorageSync('refereeState')
  }
})
