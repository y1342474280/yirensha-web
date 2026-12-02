// pages/card-pedia/card-pedia.js - 卡牌图鉴列表页（支持选卡模式）
const cardsData = require('../../data/cards.js')
const { getCategoryIcon, searchFilter, truncate, highlightEffect } = require('../../utils/format.js')
const { getCollectedCards, getDeck, saveDeck } = require('../../utils/storage.js')

// 每次渲染的卡牌数量（分片加载，优化 265 张卡牌的渲染性能）
const PAGE_SIZE = 40

// 一级分类 -> 样式 key 映射
const CAT_KEY_MAP = { '法术': 'spell', '装备': 'equip', '状态': 'status' }

// 二级分类的推荐展示顺序
const SUB_ORDER = {
  '法术': ['吟唱', '速攻', '反制'],
  '装备': ['武器', '宝具'],
  '状态': ['增益', '减益', '中性']
}

Page({
  data: {
    keyword: '',
    categories: [
      { label: '全部', key: 'all' },
      { label: '法术', key: 'spell' },
      { label: '装备', key: 'equip' },
      { label: '状态', key: 'status' }
    ],
    category: '全部',
    catKey: 'all',
    subCategory: '全部',
    subCategories: [],
    tiers: [
      { label: '全部', key: 'all' },
      { label: '一阶', key: '1' },
      { label: '二阶', key: '2' },
      { label: '三阶', key: '3' }
    ],
    tier: '全部',
    onlyCollected: false,
    filteredCount: 0,
    displayCards: [],
    collectedCount: 0,
    // 选卡模式
    deckMode: false,
    deckId: '',
    deckMainCount: 0,
    deckRiverCount: 0,
    deckTotal: 0,
    deckMainMax: 30,
    deckRiverMax: 5,
    deckFull: false
  },

  _filtered: [],
  _collectedSet: {},
  _searchTimer: null,
  // 当前卡组的卡牌ID计数（内存中快速查询）
  _deckCardCounts: {},

  onLoad: function (options) {
    // 检测是否为选卡模式
    if (options.mode === 'deckbuild' && options.deckId) {
      this.setData({ deckMode: true, deckId: options.deckId })
      wx.setNavigationBarTitle({ title: '选卡入组' })
    }
    this.refreshCollected()
    this.refreshDeckData()
    this.applyFilters()
  },

  onShow: function () {
    this.refreshCollected()
    if (this.data.deckMode) {
      this.refreshDeckData()
    }
    this.applyFilters()
  },

  onReachBottom: function () {
    this.loadMore()
  },

  refreshCollected: function () {
    var list = getCollectedCards()
    var set = {}
    list.forEach(function (id) { set[id] = true })
    this._collectedSet = set
    this.setData({ collectedCount: list.length })
  },

  // 刷新卡组数据（选卡模式）
  refreshDeckData: function () {
    if (!this.data.deckMode) return
    var deck = getDeck(this.data.deckId)
    if (!deck) {
      wx.showToast({ title: '卡组不存在', icon: 'none' })
      return
    }
    // 统计每张卡的数量（区分主卡组与牌河）
    var counts = {}
    var mainCounts = {}
    var riverCounts = {}
    ;(deck.mainDeck || []).forEach(function (id) {
      counts[id] = (counts[id] || 0) + 1
      mainCounts[id] = (mainCounts[id] || 0) + 1
    })
    ;(deck.river || []).forEach(function (id) {
      counts[id] = (counts[id] || 0) + 1
      riverCounts[id] = (riverCounts[id] || 0) + 1
    })
    this._deckCardCounts = counts
    this._deckMainCounts = mainCounts
    this._deckRiverCounts = riverCounts
    var mainCount = (deck.mainDeck || []).length
    var riverCount = (deck.river || []).length
    this.setData({
      deckMainCount: mainCount,
      deckRiverCount: riverCount,
      deckTotal: mainCount + riverCount,
      deckFull: (mainCount + riverCount) >= 35
    })
  },

  buildSubCategories: function (category) {
    if (category === '全部') return []
    var order = SUB_ORDER[category] || []
    var found = {}
    cardsData.forEach(function (c) {
      if (c.category === category && c.subCategory) {
        found[c.subCategory] = true
      }
    })
    var result = order.filter(function (s) { return found[s] })
    Object.keys(found).forEach(function (s) {
      if (result.indexOf(s) === -1) result.push(s)
    })
    return result
  },

  applyFilters: function () {
    var self = this
    var category = this.data.category
    var subCategory = this.data.subCategory
    var tier = this.data.tier
    var onlyCollected = this.data.onlyCollected
    var keyword = this.data.keyword

    var list = cardsData
    if (category !== '全部') {
      list = list.filter(function (c) { return c.category === category })
    }
    if (subCategory !== '全部') {
      list = list.filter(function (c) { return c.subCategory === subCategory })
    }
    if (tier !== '全部') {
      list = list.filter(function (c) { return c.tier === tier })
    }
    if (onlyCollected) {
      list = list.filter(function (c) { return self._collectedSet[c.id] })
    }
    if (keyword && keyword.trim()) {
      list = searchFilter(list, keyword, ['name', 'effect'])
    }

    this._filtered = list
    this.setData({ filteredCount: list.length })
    this.buildDisplay(true)
  },

  buildDisplay: function (reset) {
    var total = this._filtered.length
    var current = reset ? 0 : this.data.displayCards.length
    var end = Math.min(current + PAGE_SIZE, total)
    var slice = this._filtered.slice(0, end)
    var self = this
    var enriched = slice.map(function (c) { return self.enrich(c) })
    this.setData({ displayCards: enriched })
  },

  enrich: function (card) {
    var deckCount = 0
    var deckMainCount = 0
    var deckRiverCount = 0
    if (this.data.deckMode) {
      deckCount = this._deckCardCounts[card.id] || 0
      deckMainCount = this._deckMainCounts[card.id] || 0
      deckRiverCount = this._deckRiverCounts[card.id] || 0
    }
    return {
      id: card.id,
      name: card.name,
      value: card.value || '',
      category: card.category,
      catKey: CAT_KEY_MAP[card.category] || 'spell',
      catIcon: getCategoryIcon(card.category),
      subCategory: card.subCategory || '',
      tier: card.tier,
      tierNum: card.tierNum,
      effect: card.effect || '',
      effectShort: truncate(card.effect, 120),
      effectSegments: highlightEffect(truncate(card.effect, 120)),
      collected: !!this._collectedSet[card.id],
      deckCount: deckCount,
      deckMainCount: deckMainCount,
      deckRiverCount: deckRiverCount,
      isLegend: card.name.indexOf('·') > -1
    }
  },

  loadMore: function () {
    if (this.data.displayCards.length >= this._filtered.length) return
    this.buildDisplay(false)
  },

  onSearchInput: function (e) {
    var self = this
    var val = e.detail.value
    this.setData({ keyword: val })
    if (this._searchTimer) clearTimeout(this._searchTimer)
    this._searchTimer = setTimeout(function () {
      self.applyFilters()
      self.scrollToTop()
    }, 250)
  },

  clearSearch: function () {
    if (this._searchTimer) clearTimeout(this._searchTimer)
    this.setData({ keyword: '' })
    this.applyFilters()
    this.scrollToTop()
  },

  onFilterTap: function (e) {
    var type = e.currentTarget.dataset.type
    var val = e.currentTarget.dataset.val
    if (type === 'category') {
      this.setData({
        category: val,
        catKey: val === '全部' ? 'all' : (CAT_KEY_MAP[val] || 'all'),
        subCategory: '全部',
        subCategories: this.buildSubCategories(val)
      })
    } else if (type === 'sub') {
      this.setData({ subCategory: val })
    } else if (type === 'tier') {
      this.setData({ tier: val })
    }
    this.applyFilters()
    this.scrollToTop()
  },

  toggleCollected: function () {
    this.setData({ onlyCollected: !this.data.onlyCollected })
    this.applyFilters()
    this.scrollToTop()
  },

  resetFilters: function () {
    if (this._searchTimer) clearTimeout(this._searchTimer)
    this.setData({
      keyword: '',
      category: '全部',
      catKey: 'all',
      subCategory: '全部',
      subCategories: [],
      tier: '全部',
      onlyCollected: false
    })
    this.applyFilters()
    this.scrollToTop()
  },

  scrollToTop: function () {
    wx.pageScrollTo({ scrollTop: 0, duration: 200 })
  },

  // 点击卡牌
  onCardTap: function (e) {
    var id = e.currentTarget.dataset.id
    if (this.data.deckMode) {
      this.addToDeck(id, 'main')
    } else {
      wx.navigateTo({ url: '/pages/card-detail/card-detail?id=' + id })
    }
  },

  onCardLongPress: function (e) {
    if (!this.data.deckMode) return
    var id = e.currentTarget.dataset.id
    var count = this._deckCardCounts[id] || 0
    var self = this
    var menu = []
    var handlers = []

    menu.push('加入主卡组')
    handlers.push(function () { self.addToDeck(id, 'main', true) })

    menu.push('加入牌河')
    handlers.push(function () { self.addToDeck(id, 'river', true) })

    if (count > 0) {
      menu.push('移除一张')
      handlers.push(function () { self.removeFromDeck(id) })
    }

    menu.push('查看详情')
    handlers.push(function () {
      wx.navigateTo({ url: '/pages/card-detail/card-detail?id=' + id })
    })

    wx.showActionSheet({
      itemList: menu,
      itemColor: '#2a2520',
      success: function (res) {
        handlers[res.tapIndex]()
      }
    })
  },

  addToDeck: function (cardId, targetZone, replaceMode) {
    var deck = getDeck(this.data.deckId)
    if (!deck) {
      wx.showToast({ title: '卡组不存在', icon: 'none' })
      return
    }

    if (!deck.mainDeck) deck.mainDeck = []
    if (!deck.river) deck.river = []

    // 查找卡牌信息
    var card = cardsData.find(function (c) { return c.id === cardId })
    if (!card) return

    // 当前卡组中此ID的数量
    var sameIdCount = (this._deckCardCounts[cardId] || 0)

    if (replaceMode && sameIdCount > 0) {
      this.removeOneFromDeckInternal(deck, cardId)
    } else {
      // new card: check limits
      var total = deck.mainDeck.length + deck.river.length
      if (total >= 35) {
        wx.showToast({ title: '卡组已满35张', icon: 'none' })
        return
      }

      var sameNameCount = 0
      var allIds = deck.mainDeck.concat(deck.river)
      allIds.forEach(function (id) {
        var c = cardsData.find(function (cc) { return cc.id === id })
        if (c && c.name === card.name) sameNameCount++
      })

      var isLegend = card.name.indexOf('·') > -1
      if (isLegend && sameNameCount >= 1) {
        wx.showToast({ title: '传说卡至多1张', icon: 'none' })
        return
      }

      if (sameNameCount >= 2) {
        wx.showToast({ title: '同名卡至多2张', icon: 'none' })
        return
      }
    }

    if (targetZone === 'river') {
      if (deck.river.length >= 5) {
        wx.showToast({ title: '牌河已满5张', icon: 'none' })
        return
      }
      deck.river.push(cardId)
    } else {
      if (deck.mainDeck.length >= 30) {
        wx.showToast({ title: '主卡组已满30张', icon: 'none' })
        return
      }
      deck.mainDeck.push(cardId)
    }

    deck.updatedAt = Date.now()
    saveDeck(deck)

    // 更新内存计数
    this._deckCardCounts[cardId] = (this._deckCardCounts[cardId] || 0) + 1
    this.refreshDeckData()
    this.buildDisplay(true)
    wx.vibrateShort({ type: 'light' })
  },

  removeOneFromDeckInternal: function (deck, cardId) {
    if (deck.river && deck.river.length > 0) {
      var rIdx = deck.river.lastIndexOf(cardId)
      if (rIdx > -1) {
        deck.river.splice(rIdx, 1)
        this._deckCardCounts[cardId] = Math.max(0, (this._deckCardCounts[cardId] || 0) - 1)
        return
      }
    }
    if (deck.mainDeck && deck.mainDeck.length > 0) {
      var mIdx = deck.mainDeck.lastIndexOf(cardId)
      if (mIdx > -1) {
        deck.mainDeck.splice(mIdx, 1)
        this._deckCardCounts[cardId] = Math.max(0, (this._deckCardCounts[cardId] || 0) - 1)
      }
    }
  },

  // 从卡组移除一张卡牌
  removeFromDeck: function (cardId) {
    var deck = getDeck(this.data.deckId)
    if (!deck) return

    // 优先从牌河移除，再从主卡组移除
    var removed = false
    if (deck.river && deck.river.length > 0) {
      var rIdx = deck.river.lastIndexOf(cardId)
      if (rIdx > -1) {
        deck.river.splice(rIdx, 1)
        removed = true
      }
    }
    if (!removed && deck.mainDeck && deck.mainDeck.length > 0) {
      var mIdx = deck.mainDeck.lastIndexOf(cardId)
      if (mIdx > -1) {
        deck.mainDeck.splice(mIdx, 1)
        removed = true
      }
    }
    if (!removed) return

    deck.updatedAt = Date.now()
    saveDeck(deck)

    // 更新内存计数
    this._deckCardCounts[cardId] = Math.max(0, (this._deckCardCounts[cardId] || 0) - 1)
    this.refreshDeckData()
    this.buildDisplay(true)
    wx.vibrateShort({ type: 'light' })
    wx.showToast({ title: '已移除', icon: 'none', duration: 800 })
  },

  // 完成选卡，返回
  finishDeckBuild: function () {
    wx.navigateBack()
  }
})
