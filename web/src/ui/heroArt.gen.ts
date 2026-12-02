/**
 * 自动生成 —— 不要手改。放图到 assets/heroes/ 后跑 npm run build 会重新生成。
 *
 * 只列**确实存在**的图；缺图的英雄这里没有条目，界面会走占位版式。
 * 路径指向 assets/heroes/opt/ 下的压缩版（见 tools/opt_hero_art.mjs）。
 */

export interface HeroArt {
  /** 立绘（3:4），英雄选择界面用 */
  portrait?: string;
  /** 头像（1:1），决斗界面用 */
  avatar?: string;
}

export const HERO_ART: Record<string, HeroArt> = {
  "晏婴": { portrait: 'assets/heroes/opt/portrait/%E6%99%8F%E5%A9%B4.jpg', avatar: 'assets/heroes/opt/avatar/%E6%99%8F%E5%A9%B4.jpg' },
  "李世民": { portrait: 'assets/heroes/opt/portrait/%E6%9D%8E%E4%B8%96%E6%B0%91.jpg', avatar: 'assets/heroes/opt/avatar/%E6%9D%8E%E4%B8%96%E6%B0%91.jpg' },
  "李通崖": { portrait: 'assets/heroes/opt/portrait/%E6%9D%8E%E9%80%9A%E5%B4%96.jpg', avatar: 'assets/heroes/opt/avatar/%E6%9D%8E%E9%80%9A%E5%B4%96.jpg' },
  "柳如是": { portrait: 'assets/heroes/opt/portrait/%E6%9F%B3%E5%A6%82%E6%98%AF.jpg', avatar: 'assets/heroes/opt/avatar/%E6%9F%B3%E5%A6%82%E6%98%AF.jpg' },
  "白起": { portrait: 'assets/heroes/opt/portrait/%E7%99%BD%E8%B5%B7.jpg', avatar: 'assets/heroes/opt/avatar/%E7%99%BD%E8%B5%B7.jpg' },
  "祖冲之": { portrait: 'assets/heroes/opt/portrait/%E7%A5%96%E5%86%B2%E4%B9%8B.jpg', avatar: 'assets/heroes/opt/avatar/%E7%A5%96%E5%86%B2%E4%B9%8B.jpg' },
  "红拂女": { portrait: 'assets/heroes/opt/portrait/%E7%BA%A2%E6%8B%82%E5%A5%B3.jpg', avatar: 'assets/heroes/opt/avatar/%E7%BA%A2%E6%8B%82%E5%A5%B3.jpg' },
  "萧何": { portrait: 'assets/heroes/opt/portrait/%E8%90%A7%E4%BD%95.jpg', avatar: 'assets/heroes/opt/avatar/%E8%90%A7%E4%BD%95.jpg' },
  "薛涛": { portrait: 'assets/heroes/opt/portrait/%E8%96%9B%E6%B6%9B.jpg', avatar: 'assets/heroes/opt/avatar/%E8%96%9B%E6%B6%9B.jpg' },
  "谢道韫": { portrait: 'assets/heroes/opt/portrait/%E8%B0%A2%E9%81%93%E9%9F%AB.jpg', avatar: 'assets/heroes/opt/avatar/%E8%B0%A2%E9%81%93%E9%9F%AB.jpg' },
  "项羽": { portrait: 'assets/heroes/opt/portrait/%E9%A1%B9%E7%BE%BD.jpg', avatar: 'assets/heroes/opt/avatar/%E9%A1%B9%E7%BE%BD.jpg' },
  "鲁班": { portrait: 'assets/heroes/opt/portrait/%E9%B2%81%E7%8F%AD.jpg', avatar: 'assets/heroes/opt/avatar/%E9%B2%81%E7%8F%AD.jpg' },
};

/** 这张图存不存在（没图就别渲染 <img>，否则会出现破图图标） */
export const hasPortrait = (name: string): boolean => HERO_ART[name]?.portrait != null;
export const hasAvatar = (name: string): boolean => HERO_ART[name]?.avatar != null;
