// pages/collection/collection.js - 收藏列表页
const {
  getCollectedCards,
  getCollectedHeroes,
  toggleCardCollect,
  toggleHeroCollect
} = require('../../utils/storage.js')
const {
  getTierColor,
  getTierName,
  getCategoryColor,
  getCategoryIcon,
  getDifficultyStars,
  getDifficultyLabel,
  truncate
} = require('../../utils/format.js')

Page({
  data: {
    // 0 = 卡牌收藏, 1 = 英雄收藏
    activeTab: 0,
    cards: [],
    heroes: [],
    cardCount: 0,
    heroCount: 0
  },

  onShow() {
    // 每次进入页面刷新收藏状态（详情页可能改动收藏）
    this.loadCards()
    this.loadHeroes()
  },

  // ========== 卡牌收藏 ==========
  loadCards() {
    const ids = getCollectedCards()
    const allCards = require('../../data/cards.js')
    const cards = ids
      .map(id => allCards.find(c => c.id === id))
      .filter(Boolean)
      .map(c => ({
        id: c.id,
        name: c.name,
        category: c.category,
        subCategory: c.subCategory,
        tier: c.tier,
        tierNum: c.tierNum,
        value: c.value,
        attack: c.attack,
        durability: c.durability,
        cost: c.cost,
        effect: c.effect,
        tierColor: getTierColor(c.tierNum),
        tierName: getTierName(c.tierNum),
        catColor: getCategoryColor(c.category),
        catIcon: getCategoryIcon(c.category),
        effectShort: truncate(c.effect, 32)
      }))
    this.setData({ cards, cardCount: cards.length })
  },

  // ========== 英雄收藏 ==========
  loadHeroes() {
    const ids = getCollectedHeroes()
    const allHeroes = require('../../data/heroes.js')
    const heroes = ids
      .map(id => allHeroes.find(h => h.id === id))
      .filter(Boolean)
      .map(h => ({
        id: h.id,
        name: h.name,
        title: h.title,
        attack: h.attack,
        hp: h.hp,
        difficulty: h.difficulty,
        tags: h.tags || [],
        skill: h.skill,
        difficultyStars: getDifficultyStars(h.difficulty),
        difficultyLabel: getDifficultyLabel(h.difficulty),
        skillShort: truncate(h.skill, 38)
      }))
    this.setData({ heroes, heroCount: heroes.length })
  },

  // ========== Tab 切换 ==========
  switchTab(e) {
    const tab = Number(e.currentTarget.dataset.tab)
    if (tab === this.data.activeTab) return
    this.setData({ activeTab: tab })
  },

  // ========== 跳转详情 ==========
  goCardDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/card-detail/card-detail?id=${id}` })
  },

  goHeroDetail(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/pages/hero-detail/hero-detail?id=${id}` })
  },

  // ========== 取消收藏 ==========
  removeCard(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '取消收藏',
      content: '确定要将这张卡牌移出收藏吗？',
      confirmColor: '#c0392b',
      success: res => {
        if (res.confirm) {
          toggleCardCollect(id)
          this.loadCards()
          wx.showToast({ title: '已取消收藏', icon: 'none' })
        }
      }
    })
  },

  removeHero(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '取消收藏',
      content: '确定要将这位英雄移出收藏吗？',
      confirmColor: '#c0392b',
      success: res => {
        if (res.confirm) {
          toggleHeroCollect(id)
          this.loadHeroes()
          wx.showToast({ title: '已取消收藏', icon: 'none' })
        }
      }
    })
  }
})
