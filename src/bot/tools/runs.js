import { tool, P, day, page, runRow, matchFlow, matchSource, detailRow, byPattern, vnTime } from './common.js';

export const listRuns = tool(
  'list_runs',
  'Liệt kê từng dòng (từng lượt chạy) trên trang Monitor ETL của 1 ngày lịch, đúng như trên portal: JOBID, FLOWID, luồng, nguồn/đích, số bản ghi, trạng thái, giờ bắt đầu/kết thúc, thời lượng, cờ cảnh báo dữ liệu. Lọc theo tab, luồng, trạng thái, khoảng giờ; 50 dòng mỗi trang.',
  {
    date: P.date(),
    source: P.source,
    flow: P.flow,
    status: { type: 'string', description: 'Success, Processing, Warrning, hoặc "not_success" để lấy mọi dòng không Success' },
    flagged: { type: 'boolean', description: 'true: chỉ lấy dòng có cảnh báo dữ liệu (nút ETL Details)' },
    start_time: { type: 'string', description: 'Giờ bắt đầu từ, dạng HH:MM' },
    end_time: { type: 'string', description: 'Giờ bắt đầu đến, dạng HH:MM' },
    offset: P.offset,
  },
  ['date'],
  async (ctx, { date, source, flow, status, flagged, start_time: fromTime, end_time: toTime, offset }) => {
    const d = day(ctx, date);
    const flows = (await ctx.data.loadDay(d))
      .filter((f) => matchSource(f, source) && matchFlow(f, flow))
      .filter((f) => {
        if (!status) return true;
        if (status === 'not_success') return f.FLOW_STATUS !== 'Success';
        return String(f.FLOW_STATUS).toLowerCase() === String(status).toLowerCase();
      })
      .filter((f) => flagged === undefined || (f.ETL_ERROR_FLAG === 1) === flagged)
      .filter((f) => {
        const hm = vnTime(f.FLOW_START_TIME)?.slice(11, 16) || '';
        return (!fromTime || hm >= fromTime) && (!toTime || hm <= toTime);
      })
      .sort((a, b) => String(a.FLOW_START_TIME).localeCompare(String(b.FLOW_START_TIME)));
    return { date: d, ...page(flows.map(runRow), offset) };
  },
);

export const getRun = tool(
  'get_run',
  'Xem đầy đủ 1 lượt chạy theo JOBID + FLOWID: toàn bộ thông tin dòng và chi tiết lỗi (Error details) / cảnh báo dữ liệu (ETL Details) của dòng đó, gom theo mẫu thông điệp.',
  { job_id: { type: 'integer' }, flow_id: { type: 'integer' }, date: P.date('Ngày của lượt chạy (nên có)') },
  ['job_id', 'flow_id'],
  async (ctx, { job_id: jobId, flow_id: flowId, date }) => {
    const f = await ctx.data.findRun(jobId, flowId, date ? day(ctx, date) : null);
    if (!f) return { error: 'Không tìm thấy lượt chạy này. Hãy cho biết ngày của lượt chạy (date).' };
    const [errs, warns] = await Promise.all([
      ctx.data.getDetails('error', f.JOBID, f.FLOWID),
      f.ETL_ERROR_FLAG === 1 ? ctx.data.getDetails('warning', f.JOBID, f.FLOWID) : Promise.resolve([]),
    ]);
    return {
      run: runRow(f),
      error_details: { total: errs.length, by_pattern: byPattern(errs), first_rows: errs.slice(0, 20).map(detailRow) },
      data_warnings: { total: warns.length, by_pattern: byPattern(warns), first_rows: warns.slice(0, 20).map(detailRow) },
    };
  },
);
