import { CXMap, Cx } from '~~/server/protocol/cx'
import { SignMode } from '~/constants/cx'
import { prisma } from '~~/server/utils/db'
import { resolveCx } from '~~/server/utils/cx-instance'

// 手机浏览器上传照片的一键拍照签到接口。
// 不走 /api/cx（那里要求 next-auth 登录态），因为是本机自用工具：链接 + 照片就够了。
// 账号默认取数据库里最近登录过的那个学习通账号。

const MAX_PHOTO_SIZE = 10 * 1024 * 1024

// 自动重登冷却：同一账号 6 小时内最多自动登录一次。
// 频繁调 /api/login 是最容易被学习通判定「异常访问」的行为之一。
const RELOGIN_COOLDOWN_MS = 6 * 60 * 60 * 1000
const globalForRelogin = globalThis as unknown as { __cxLastAutoLogin?: Map<string, number> }
const lastAutoLogin = globalForRelogin.__cxLastAutoLogin ??= new Map<string, number>()

// 默认连「自动重登」都不做（NUXT_AUTO_RELOGIN=false）：
// 登录态过期就明确提示，让你自己决定要不要重新登录，绝不偷偷再调登录接口。
const AUTO_RELOGIN_ENABLED = process.env.NUXT_AUTO_RELOGIN === 'true'

function extractActivityId(text: string) {
  const patterns = [
    /(?:activePrimaryId|propertyId|activeId|aid)=(\d{6,})/i,
    /signin:aid=(\d{6,})/i,
    /\/(?:pptSign|signDetail|showAction)\/(\d{6,})/i,
  ]

  for (const pattern of patterns) {
    const matched = text.match(pattern)
    if (matched)
      return matched[1]
  }

  return null
}

function extractChatId(text: string) {
  return text.match(/(?:chatId|chatid)=([^&#\s]+)/i)?.[1] ?? null
}

export default defineEventHandler(async (event) => {
  const parts = await readMultipartFormData(event)
  const field = (name: string) => parts?.find(part => part.name === name && !part.filename)?.data.toString()
  const photo = parts?.find(part => part.name === 'photo' && part.filename)

  const link = String(field('link') ?? '').trim()
  const activityId = String(field('activityId') ?? '') || extractActivityId(link) || ''
  const chatId = String(field('chatId') ?? '') || extractChatId(link) || ''
  const uidInput = String(field('uid') ?? '').trim()

  if (!activityId)
    return ResOp.error(400, '没认出来签到编号：请把学习通签到卡片里的完整链接粘贴进来')

  if (!chatId)
    return ResOp.error(400, '这个链接里没有 chatId，一键接口目前只处理「群里的拍照签到」')

  if (!photo?.data?.length)
    return ResOp.error(400, '请先选一张照片')

  if (photo.data.length > MAX_PHOTO_SIZE)
    return ResOp.error(400, '照片超过 10MB，请换一张小一点的')

  const account = uidInput
    ? await prisma.cxAccount.findUnique({ where: { uid: uidInput } })
    : await prisma.cxAccount.findFirst({ orderBy: { lastLoginTime: 'desc' } })

  if (!account)
    return ResOp.error(400, '数据库里没有学习通账号，请先正常登录一次后面板')

  // 签到链接里带着 uid：和自己不一致说明拿到的是别人的链接。
  // 别人转发你的链接时，签到记录就会挂到链接主人的账号上（「怎么签的是别人的数据」）。
  const linkUid = link.match(/[?&]uid=(\d+)/)?.[1] ?? ''
  if (linkUid && linkUid !== String(account.uid)) {
    return ResOp.error(
      400,
      `这条签到链接属于另一个学习通账号（uid ${linkUid}），当前登录的是 ${account.uid}。`
      + '请用自己的手机抓自己的签到卡片链接，不要转发现成的签到链接。',
    )
  }

  // —— 用量护栏：防止手抖/反复重试把自己送进风控（不是绕过检测，是少触发）——
  const dayStart = new Date()
  dayStart.setHours(0, 0, 0, 0)
  const usedToday = await prisma.signLog.count({
    where: { accountId: account.uid, mode: SignMode.Manual, time: { gte: dayStart } },
  })
  if (usedToday >= 3) {
    return ResOp.error(429, '今天已经提交过 3 次了，先别再试了——频繁提交本身就是「异常访问」的特征，明天或找老师处理')
  }
  const lastAttempt = await prisma.signLog.findFirst({
    where: { accountId: account.uid, mode: SignMode.Manual },
    orderBy: { time: 'desc' },
  })
  if (lastAttempt && Date.now() - lastAttempt.time.getTime() < 60_000) {
    return ResOp.error(429, '刚提交过不到 1 分钟，别重复点——等一分钟再说')
  }

  let cx = resolveCx(account)
  const filename = photo.filename || 'photo.jpg'

  let result = ''
  try {
    // 只拉一次签到页：既用来判断登录态，也复用给 preSignGroup，避免同一个页面请求两次
    let html = ''
    try {
      html = await cx.groupSignPage(activityId, chatId)
    }
    catch {
      html = ''
    }

    if (html.includes('用户未登录') && account.username && account.password) {
      if (!AUTO_RELOGIN_ENABLED) {
        result = '学习通登录态过期了。请在手机 App 里正常打开一次学习通，然后在面板点「重新登录」再试（本工具已默认不自动登录）'
      }
      else {
        const last = lastAutoLogin.get(account.uid) ?? 0
        if (Date.now() - last < RELOGIN_COOLDOWN_MS) {
          result = '学习通登录态失效了。为避免频繁登录触发风控，请先用手机 App 正常登录一次，再回面板手动点「重新登录」'
        }
        else {
          lastAutoLogin.set(account.uid, Date.now())
          const fresh = new Cx({ username: account.username, password: account.password })
          const loginResult = await fresh.login().catch(() => null)
          if (fresh.user.logged) {
            cx = fresh
            html = ''
            await prisma.cxAccount.update({
              where: { uid: fresh.user.uid },
              data: {
                cookies: fresh.getCookie('', 'json') as any,
                info: fresh.user as any,
                lastLoginTime: new Date(),
              },
            })
            CXMap.set(String(fresh.user.uid), fresh)
          }
          else {
            result = `学习通登录态失效，自动重登也没成功${loginResult ? `（${loginResult}）` : ''}：请到面板里重新登录一次这个账号`
          }
        }
      }
    }

    if (!result) {
      // 空串代表还能签，非空就是「您已签到过了」「签到已结束」之类的提示
      const status = await cx.preSignGroup(activityId, chatId, html || undefined)
      result = status || await cx.signPhotoGroup(
        activityId,
        await cx.uploadPhotoToPan(photo.data, filename),
        filename,
      )
    }
  }
  catch (error: any) {
    result = error?.message ?? '签到失败'
  }

  await prisma.signLog.create({
    data: {
      activityId,
      activityName: '群签到',
      type: 5,
      mode: SignMode.Manual,
      result,
      time: new Date(),
      accountId: account.uid,
    },
  }).catch(() => {})

  return ResOp.success({ uid: account.uid, activityId, chatId, result })
})
