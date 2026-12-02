// pages/hero-detail/hero-detail.js - 英雄详情页（支持左右滑动切换）
const { isHeroCollected, toggleHeroCollect } = require('../../utils/storage.js')
const { getDifficultyStars, getDifficultyLabel } = require('../../utils/format.js')

// 规范化标签：将 "资源，节奏" 这类逗号拼接拆分为独立标签
function normalizeTags(tags) {
  if (!tags || !Array.isArray(tags)) return []
  var out = []
  tags.forEach(function (t) {
    if (!t) return
    String(t).split(/[,，]/).forEach(function (s) {
      var v = s.trim()
      if (v) out.push(v)
    })
  })
  return out
}

// 将技能全文按 \n 分段，并尝试拆分 "技能名：描述"
function parseSkill(skill) {
  if (!skill) return []
  var lines = String(skill).split('\n')
  var result = []
  lines.forEach(function (line) {
    var text = line.trim()
    if (!text) return
    var idx = text.indexOf('：')
    if (idx > -1 && idx <= 12) {
      result.push({ name: text.substring(0, idx), desc: text.substring(idx + 1).trim() })
    } else {
      result.push({ name: '', desc: text })
    }
  })
  return result
}

Page({
  data: {
    id: '',
    hero: null,
    skillSegments: [],
    isCollected: false,
    notFound: false,
    // 滑动切换相关
    heroIds: [],        // 所有英雄ID列表
    currentIndex: 0,    // 当前英雄索引
    hasPrev: false,
    hasNext: false,
    slideDirection: ''  // 'left' | 'right' | '' 用于动画
  },

  onLoad: function (options) {
    var id = options.id
    if (!id) {
      this.setData({ notFound: true })
      return
    }
    var heroes = require('../../data/heroes.js')
    var heroIds = heroes.map(function (h) { return h.id })
    var index = heroIds.indexOf(id)
    if (index === -1) {
      this.setData({ notFound: true })
      return
    }

    this.setData({
      heroIds: heroIds,
      currentIndex: index,
      hasPrev: index > 0,
      hasNext: index < heroIds.length - 1
    })
    this.loadHero(id)
  },

  // 加载英雄数据
  loadHero: function (id) {
    var heroes = require('../../data/heroes.js')
    var raw = heroes.find(function (h) { return h.id === id })
    if (!raw) {
      this.setData({ notFound: true })
      return
    }

    var hero = Object.assign({}, raw, {
      _tags: normalizeTags(raw.tags),
      _stars: getDifficultyStars(raw.difficulty),
      _diffLabel: getDifficultyLabel(raw.difficulty),
      _starArr: this.buildStarArr(raw.difficulty)
    })

    wx.setNavigationBarTitle({ title: raw.name || '英雄详情' })

    this.setData({
      id: id,
      hero: hero,
      skillSegments: parseSkill(raw.skill),
      isCollected: isHeroCollected(id)
    })
  },

  onShow: function () {
    if (this.data.id) {
      this.setData({ isCollected: isHeroCollected(this.data.id) })
    }
  },

  buildStarArr: function (diff) {
    var arr = []
    var n = Math.max(0, Math.min(5, Number(diff) || 0))
    for (var i = 0; i < 5; i++) {
      arr.push(i < n ? 1 : 0)
    }
    return arr
  },

  // ========== 触摸滑动 ==========
  onTouchStart: function (e) {
    this._touchStartX = e.touches[0].clientX
    this._touchStartY = e.touches[0].clientY
    this._touchStartTime = Date.now()
  },

  onTouchEnd: function (e) {
    if (!this._touchStartX) return
    var endX = e.changedTouches[0].clientX
    var endY = e.changedTouches[0].clientY
    var dx = endX - this._touchStartX
    var dy = endY - this._touchStartY
    var dt = Date.now() - this._touchStartTime

    // 水平滑动距离 > 垂直滑动距离，且滑动距离 > 50，时间 < 500ms
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 50 && dt < 500) {
      if (dx > 0) {
        // 右滑 → 上一个
        this.goPrev()
      } else {
        // 左滑 → 下一个
        this.goNext()
      }
    }
    this._touchStartX = null
  },

  goPrev: function () {
    if (!this.data.hasPrev) {
      wx.showToast({ title: '已是第一个', icon: 'none', duration: 800 })
      return
    }
    var newIndex = this.data.currentIndex - 1
    var newId = this.data.heroIds[newIndex]
    this.setData({
      currentIndex: newIndex,
      hasPrev: newIndex > 0,
      hasNext: newIndex < this.data.heroIds.length - 1,
      slideDirection: 'right'
    })
    this.loadHero(newId)
    wx.vibrateShort({ type: 'light' })
    // 清除动画方向
    setTimeout(function () {
      this.setData({ slideDirection: '' })
    }.bind(this), 300)
  },

  goNext: function () {
    if (!this.data.hasNext) {
      wx.showToast({ title: '已是最后一个', icon: 'none', duration: 800 })
      return
    }
    var newIndex = this.data.currentIndex + 1
    var newId = this.data.heroIds[newIndex]
    this.setData({
      currentIndex: newIndex,
      hasPrev: newIndex > 0,
      hasNext: newIndex < this.data.heroIds.length - 1,
      slideDirection: 'left'
    })
    this.loadHero(newId)
    wx.vibrateShort({ type: 'light' })
    setTimeout(function () {
      this.setData({ slideDirection: '' })
    }.bind(this), 300)
  },

  onCollectTap: function () {
    var res = toggleHeroCollect(this.data.id)
    this.setData({ isCollected: res })
    wx.showToast({
      title: res ? '已加入收藏' : '已取消收藏',
      icon: 'none',
      duration: 1200
    })
    if (wx.vibrateShort) {
      wx.vibrateShort({ type: 'light' })
    }
  },

  goBack: function () {
    wx.navigateBack()
  }
})
