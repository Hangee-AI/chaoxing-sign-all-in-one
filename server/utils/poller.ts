import { ActivityStatusEnum, ActivityTypeEnum, SignMode } from '~/constants/cx'

/**
 * 群聊签到的轮询引擎。
 * 老师在群里发的签到本质是班级活动，定时拉取班级活动列表就能发现并签到。
 * 学习通网页版聊天(im.chaoxing.com)要先用手机扫码激活一次才会下发环信 token，
 * 激活成功后 im_login_check 会关掉这里的轮询，改用长连接推送。
 *
 * ⚠️ 风控考虑（2026-12-10 起默认关闭）：
 * 每 60 秒拉一遍 16 门课的活动列表，是学习通判定「异常访问」最明显的特征之一。
 * 现在必须显式设置 NUXT_AUTO_SIGN=true 才会启动；间隔下限也被抬到 5 分钟。
 */
export const AUTO_SIGN_ENABLED = process.env.NUXT_AUTO_SIGN === 'true'
export const POLL_INTERVAL_MS = Math.max(Number(process.env.NUXT_MONITOR_INTERVAL ?? 900_000), 300_000)

// 课程列表不用每轮都刷新（每轮一次 = 每轮多一次请求），每 10 轮刷一次即可
const COURSE_REFRESH_EVERY = 10

const globalForPoller = globalThis as unknown as {
  __cxPollTimers?: Map<string, NodeJS.Timeout>
  __cxPollAttempted?: Map<string, Set<string>>
  __cxPollRounds?: Map<string, number>
}

const timers = globalForPoller.__cxPollTimers ??= new Map<string, NodeJS.Timeout>()
const attempted = globalForPoller.__cxPollAttempted ??= new Map<string, Set<string>>()
const rounds = globalForPoller.__cxPollRounds ??= new Map<string, number>()

async function pollOnce(uid: string) {
  const account = await prisma.cxAccount.findUnique({
    where: { uid },
    include: { courses: true },
  })

  if (!account) {
    console.log(`[自动签到] 账号 ${uid} 已删除，停止轮询`)
    stopPoller(uid)
    return
  }

  const cx = resolveCx(account)
  cx.setting = account.setting as unknown as CX.Setting

  const round = (rounds.get(uid) ?? 0) + 1
  rounds.set(uid, round)

  // 每 10 轮才刷新一次课程列表：老师新开的课如果只靠旧列表会漏，但不需要每轮都拉
  if (round % COURSE_REFRESH_EVERY === 1) {
    try {
      cx.courseList = await cx.getCourseList()
    }
    catch (error: any) {
      if (cx.courseList.length === 0)
        cx.courseList = account.courses as unknown as CX.Course[]

      console.error(`[自动签到] 刷新课程列表失败（账号 ${uid}），本轮沿用 ${cx.courseList.length} 门旧课程:`, error?.message ?? error)
    }
  }
  else if (cx.courseList.length === 0) {
    cx.courseList = account.courses as unknown as CX.Course[]
  }

  let doingSignList: Awaited<ReturnType<typeof cx.getAllActivity>> = []

  try {
    doingSignList = await cx.getAllActivity(ActivityTypeEnum.Sign, ActivityStatusEnum.Doing)
  }
  catch (error: any) {
    console.error(`[自动签到] 拉取活动列表失败（账号 ${uid}），可能是学习通登录态失效，请在网页重新登录该账号:`, error?.message ?? error)
    return
  }

  const done = attempted.get(uid) ?? new Set<string>()

  console.log(`[自动签到] ${new Date().toLocaleTimeString()} 轮询完成，进行中的签到: ${doingSignList.length} 个（课程 ${cx.courseList.length} 门）`)

  for (const item of doingSignList) {
    const activityId = String(item.id)
    if (done.has(activityId))
      continue

    // 先占位，避免同一个签到反复重试造成重复请求
    done.add(activityId)

    try {
      const activity = await cx.getActivityDetail(item.id)
      const result = await cx.handleSign(item.course, activity, cx.setting)

      console.log(`[自动签到] 课程: ${item.course.name} 活动: ${activity.name ?? item.name} 结果: ${result}`)

      await prisma.signLog.create({
        data: {
          activityId: String(activity.id ?? item.id),
          activityName: activity.name ?? item.name,
          type: activity.otherId ?? item.type,
          result,
          time: new Date(),
          mode: SignMode.Auto,
          accountId: uid,
        },
      })
    }
    catch (error: any) {
      // 网络等异常时释放占位，下一轮重试；签到通常只开放几分钟，不能永远跳过
      done.delete(activityId)
      console.error(`[自动签到] ${item.course.name} 处理失败:`, error?.message ?? error)
    }
  }

  attempted.set(uid, done)
}

export function startPoller(uid: string) {
  if (!AUTO_SIGN_ENABLED) {
    console.log('[自动签到] 未开启（默认关闭，避免高频轮询触发学习通风控）。需要时在 .env 设 NUXT_AUTO_SIGN=true')
    return
  }

  stopPoller(uid)

  console.log(`[自动签到] 启动轮询，账号 ${uid}，间隔 ${POLL_INTERVAL_MS / 1000}s`)

  pollOnce(uid).catch((error) => {
    console.error('[自动签到] 首次轮询失败:', error?.message ?? error)
  })

  const timer = setInterval(() => {
    pollOnce(uid).catch((error) => {
      console.error('[自动签到] 轮询失败:', error?.message ?? error)
    })
  }, POLL_INTERVAL_MS)

  timers.set(uid, timer)
}

export function stopPoller(uid: string) {
  const timer = timers.get(uid)
  if (timer) {
    clearInterval(timer)
    timers.delete(uid)
    console.log(`[自动签到] 已停止轮询，账号 ${uid}`)
  }
  attempted.delete(uid)
  rounds.delete(uid)
}

export function isPolling(uid: string) {
  return timers.has(uid)
}
