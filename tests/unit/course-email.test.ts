import { afterEach, describe, expect, it, vi } from 'vitest';

const { batchSend } = vi.hoisted(() => ({ batchSend: vi.fn() }));
vi.mock('resend', () => ({
  Resend: vi.fn().mockImplementation(() => ({ batch: { send: batchSend } })),
}));

describe('Notifications de nouveaux cours', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('continue les lots suivants et journalise un refus Resend sans données personnelles', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_test_only');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    batchSend
      .mockResolvedValueOnce({ data: null, error: { name: 'rate_limit_exceeded' } })
      .mockResolvedValueOnce({ data: { data: [{ id: 'email-123' }], errors: [] }, error: null });
    const { sendNewCourseNotifications } = await import('@/lib/email');
    const course = {
      title: 'Yoga Matinal',
      slug: 'yoga-matinal',
      duration: 30,
      theme: 'Hatha',
      thumbnail: null,
    };
    const recipients = Array.from({ length: 101 }, (_, index) => ({
      email: `member-${index}@example.com`,
      name: null,
    }));

    await sendNewCourseNotifications([course], recipients);

    expect(batchSend.mock.calls.map(([batch]) => batch.length)).toEqual([100, 1]);
    expect(batchSend.mock.calls[1]).toEqual([
      [expect.objectContaining({ to: 'member-100@example.com', html: expect.stringContaining('/cours/yoga-matinal') })],
      { batchValidation: 'permissive' },
    ]);
    expect(consoleError).toHaveBeenCalledWith(
      '[EMAIL_NEW_COURSE] Resend rejected batch',
      { reason: 'rate_limit_exceeded', failed: 100 },
    );
  });
});
