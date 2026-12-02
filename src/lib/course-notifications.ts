import { after } from 'next/server';
import { prisma } from '@/lib/prisma';
import { sendNewCourseNotifications } from '@/lib/email';

export function scheduleNewCourseNotifications(
  courses: Parameters<typeof sendNewCourseNotifications>[0],
) {
  if (courses.length === 0) return;

  after(async () => {
    try {
      const recipients = await prisma.user.findMany({
        where: { notifNewCourses: true, emailVerified: { not: null } },
        select: { email: true, name: true },
      });
      await sendNewCourseNotifications(courses, recipients);
    } catch {
      console.error('[EMAIL_NEW_COURSE] Could not process publication notifications');
    }
  });
}
