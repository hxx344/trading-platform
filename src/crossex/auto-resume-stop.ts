import type { Book } from './ledger.ts';
import { logCheck } from './open-retry.ts';

// 人工核对和自动恢复共用停发事务。只撤销授权，保留在途、已记进度和人工处理入口。
export function stopAutoResume(book: Book, reason: string, at: number) {
  const message = reason + '，已停止自动恢复，请人工核对后继续';
  book.update(s => {
    delete s.job!.autoResume;
    s.job!.message = message;
    s.job!.updatedAt = at;
    logCheck(s.job!, at, reason, '已停止自动恢复，转人工核对');
  });
  return message;
}
