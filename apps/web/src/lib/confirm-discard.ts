/** 確認是否放棄尚未儲存的欄位。 */
export function confirmDiscardChanges() {
  return window.confirm('目前表單有未儲存的內容。要放棄修改嗎？');
}
