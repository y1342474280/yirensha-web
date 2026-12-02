// pages/card-detail/card-detail.js - 卡牌详情页
const cardsData = require('../../data/cards.js')
const { getCategoryColor, getCategoryIcon, getTierColor, highlightEffect } = require('../../utils/format.js')
const { isCardCollected, toggleCardCollect } = require('../../utils/storage.js')

// 一级分类 -> 样式 key 映射
const CAT_KEY_MAP = { '法术': 'spell', '装备': 'equip', '状态': 'status' }

Page({
  data: {
    id: '',
    card: null,
    catKey: 'spell',
    catIcon: '◆',
    catColor: '#5a4a75',
    tierColor: '#3a7a55',
    collected: false,
    stats: [],          // 结构化数值属性 [{ label, value, key }]
    hasStats: false,
    effectSegments: [], // 效果文本分段（关键字高亮）
    notFound: false
  },

  onLoad(options) {
    const id = options.id || ''
    const card = cardsData.find(c => c.id === id)
    if (!card) {
      this.setData({ notFound: true, id })
      return
    }
    const catKey = CAT_KEY_MAP[card.category] || 'spell'
    const stats = this.buildStats(card)
    this.setData({
      id,
      card,
      catKey,
      catIcon: getCategoryIcon(card.category),
      catColor: getCategoryColor(card.category),
      tierColor: getTierColor(card.tierNum),
      collected: isCardCollected(card.id),
      stats,
      hasStats: stats.length > 0,
      effectSegments: highlightEffect(card.effect || '')
    })
    // 动态设置导航栏标题为卡牌名称
    wx.setNavigationBarTitle({ title: card.name })
  },

  // 根据分类构建数值属性
  buildStats(card) {
    const stats = []
    if (card.category === '装备') {
      stats.push({ label: '攻击力', value: card.attack, key: 'attack' })
      stats.push({ label: '耐久度', value: card.durability, key: 'durability' })
    } else if (card.category === '状态') {
      stats.push({ label: '消耗', value: card.cost, key: 'cost' })
    } else if (card.category === '法术') {
      if (card.cost && card.cost > 0) {
        stats.push({ label: '消耗', value: card.cost, key: 'cost' })
      }
    }
    return stats
  },

  // 切换收藏
  toggleCollect() {
    const nowCollected = toggleCardCollect(this.data.id)
    this.setData({ collected: nowCollected })
    wx.showToast({
      title: nowCollected ? '已收藏' : '已取消收藏',
      icon: 'none',
      duration: 1200
    })
  },

  goBack() {
    wx.navigateBack()
  }
})
