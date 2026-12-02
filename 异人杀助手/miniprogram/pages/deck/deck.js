// pages/deck/deck.js - 卡组列表页
const { getDecks, saveDeck, deleteDeck } = require('../../utils/storage.js')

// 主卡组上限、牌河上限、总上限
const MAIN_MAX = 30
const RIVER_MAX = 5
const TOTAL_MAX = MAIN_MAX + RIVER_MAX

Page({
  data: {
    decks: [],
    deckCount: 0
  },

  onShow() {
    // 每次进入页面刷新卡组列表（编辑/组建后可能变化）
    this.loadDecks()
  },

  // ========== 加载卡组列表 ==========
  loadDecks() {
    const rawDecks = getDecks() || []
    const decks = rawDecks
      .map(d => {
        const mainCount = (d.mainDeck || []).length
        const riverCount = (d.river || []).length
        const totalCount = mainCount + riverCount
        const progress = Math.min(100, Math.round(totalCount / TOTAL_MAX * 100))
        const isComplete = mainCount === MAIN_MAX && riverCount === RIVER_MAX
        let statusText = '组建中'
        if (isComplete) statusText = '已完成'
        else if (totalCount === 0) statusText = '未开始'
        return {
          id: d.id,
          name: d.name || '未命名卡组',
          mainCount,
          riverCount,
          totalCount,
          progress,
          isComplete,
          statusText,
          updatedAt: d.updatedAt || d.createdAt || 0,
          formattedDate: this.formatDate(d.updatedAt || d.createdAt)
        }
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    this.setData({ decks, deckCount: decks.length })
  },

  // ========== 时间格式化 ==========
  formatDate(ts) {
    if (!ts) return ''
    const d = new Date(ts)
    const pad = n => (n < 10 ? '0' + n : '' + n)
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
  },

  // ========== 新建卡组 ==========
  createDeck() {
    const now = Date.now()
    const id = 'deck_' + now
    const deck = {
      id: id,
      name: '新卡组',
      mainDeck: [],
      river: [],
      createdAt: now,
      updatedAt: now
    }
    saveDeck(deck)
    wx.navigateTo({
      url: '/pages/deck-builder/deck-builder?id=' + id
    })
  },

  // ========== 编辑卡组 ==========
  editDeck(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({
      url: '/pages/deck-builder/deck-builder?id=' + id
    })
  },

  // ========== 删除卡组（二次确认） ==========
  deleteDeck(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    const deck = this.data.decks.find(d => d.id === id)
    const name = deck ? deck.name : '该卡组'
    wx.showModal({
      title: '删除卡组',
      content: '确定要删除「' + name + '」吗？此操作不可恢复。',
      confirmText: '删除',
      confirmColor: '#c0392b',
      success: res => {
        if (res.confirm) {
          deleteDeck(id)
          this.loadDecks()
          wx.showToast({ title: '已删除', icon: 'none' })
        }
      }
    })
  }
})
