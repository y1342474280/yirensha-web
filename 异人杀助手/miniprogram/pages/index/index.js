// pages/index/index.js - 首页 · 水墨非对称
const app = getApp()

Page({
  data: {
    heroCount: 0,
    cardCount: 0,
    loaded: false,
    navItems: [
      { id: 'hero',   char: '英', color: '#8a3a30', label: '英雄图鉴', hint: '英雄',        delay: 300, path: '/pages/hero-pedia/hero-pedia' },
      { id: 'card',   char: '牌', color: '#4a6a8a', label: '卡牌图鉴', hint: '卡牌',        delay: 380, path: '/pages/card-pedia/card-pedia' },
      { id: 'deck',   char: '组', color: '#4a7a5a', label: '卡组管理', hint: '组建卡组',    delay: 460, path: '/pages/deck/deck' },
      { id: 'ref',    char: '裁', color: '#a88a4a', label: '裁判模式', hint: '双玩家记录',  delay: 540, path: '/pages/referee/referee' },
      { id: 'rule',   char: '规', color: '#6a5a7a', label: '规则图鉴', hint: '词条与规则',  delay: 620, path: '/pages/rule-pedia/rule-pedia' },
      { id: 'fav',    char: '藏', color: '#5a5550', label: '我的收藏', hint: '已藏内容',    delay: 700, path: '/pages/collection/collection' }
    ]
  },

  onLoad() {
    var cards = require('../../data/cards.js')
    var heroes = require('../../data/heroes.js')
    var refState = app.globalData.refereeState
    var navItems = this.data.navItems.slice()
    navItems[0].hint = heroes.length + '位英雄'
    navItems[1].hint = cards.length + '张卡牌'
    navItems[3].hint = refState ? '继续对局' : '双玩家记录'

    this.setData({
      cardCount: cards.length,
      heroCount: heroes.length,
      navItems: navItems
    })

    var self = this
    setTimeout(function () {
      self.setData({ loaded: true })
    }, 50)
  },

  onShow() {
    var refState = app.globalData.refereeState
    var navItems = this.data.navItems.slice()
    navItems[3].hint = refState ? '继续对局' : '双玩家记录'
    this.setData({ navItems: navItems })
  },

  onNavTap(e) {
    var path = e.currentTarget.dataset.path
    wx.navigateTo({ url: path })
  }
})
