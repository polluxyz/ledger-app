import { HttpStatus, Injectable } from '@nestjs/common';
import {
  Category,
  CategoryIcon,
  CategoryType,
  ErrorCode,
  TransactionType,
  UpdateCategoryRequest,
} from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { assertLedgerWritable } from '../debts/debt-ledger-access';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * 分類的業務邏輯。分類永遠隸屬某個帳本，且與交易共用同一種型別（INCOME／
 * EXPENSE）。兩條主要規則：同一帳本、同一型別下名稱唯一；只要有交易（含已軟
 * 刪除者）引用，就不得刪除該分類。
 */

/** 從資料庫選出的分類資料列。 */
interface CategoryRow {
  id: string;
  ledgerId: string;
  name: string;
  icon: string | null;
  type: TransactionType;
  sortOrder: number;
  createdAt: Date;
}

@Injectable()
export class CategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  /** 列出帳本的分類，可選擇以型別篩選。 */
  async list(ledgerId: string, type?: CategoryType): Promise<Category[]> {
    const categories = await this.prisma.category.findMany({
      where: { ledgerId, ...(type ? { type } : {}) },
      // 次要鍵 `name` 不是裝飾：`sortOrder` 加上去之前就存在的分類全是預設值 0，
      // 少了它，那些分類之間又回到沒有確定順序的狀態。
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return categories.map((category) => this.toCategory(category));
  }

  /** 新增分類。名稱在（帳本, 型別）範圍內必須唯一（靠 DB 唯一索引擋重複）。 */
  async create(
    ledgerId: string,
    name: string,
    type: CategoryType,
    icon?: CategoryIcon | null,
  ): Promise<Category> {
    return this.writeCategory(this.prisma, ledgerId, name, type, icon);
  }

  /** 在呼叫端鎖定帳本與成員後建立分類。若同名則回滾整組並退回配對。 */
  async createInTransaction(
    tx: Prisma.TransactionClient,
    ledgerId: string,
    userId: string,
    name: string,
    type: CategoryType,
    icon?: CategoryIcon | null,
  ): Promise<Category> {
    await assertLedgerWritable(tx, userId, ledgerId);
    return this.writeCategory(tx, ledgerId, name, type, icon);
  }

  private async writeCategory(
    client: Prisma.TransactionClient,
    ledgerId: string,
    name: string,
    type: CategoryType,
    icon?: CategoryIcon | null,
  ): Promise<Category> {
    // 排到同型別的最後。少了這一步，新分類會拿到 `sortOrder` 的預設值 0，
    // 於是和「餐飲」並列第一，靠名稱插進預設分類中間——使用者剛加的東西
    // 出現在清單中央，看起來像亂跳。
    const sortOrder = await this.nextSortOrder(ledgerId, type, client);

    try {
      const category = await client.category.create({
        data: { ledgerId, name, type, sortOrder, icon: icon ?? null },
      });
      return this.toCategory(category);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw this.nameTaken();
      }
      throw error;
    }
  }

  /**
   * 在新增交易的同一個資料庫交易中取得或建立分類。略過唯一鍵衝突，避免併發同名
   * 請求讓 PostgreSQL 交易中止；讀回時會取得先完成寫入的那一筆。
   */
  async findOrCreateByName(
    client: Prisma.TransactionClient,
    ledgerId: string,
    type: CategoryType,
    name: string,
  ): Promise<string> {
    const sortOrder = await this.nextSortOrder(ledgerId, type, client);
    await client.category.createMany({
      data: [{ ledgerId, type, name, icon: null, sortOrder }],
      skipDuplicates: true,
    });
    const category = await client.category.findUniqueOrThrow({
      where: { ledgerId_type_name: { ledgerId, type, name } },
    });
    return category.id;
  }

  /** 僅更新有送出的欄位；空請求沒有可執行的變更，因此回 400。 */
  async update(
    ledgerId: string,
    categoryId: string,
    input: UpdateCategoryRequest,
  ): Promise<Category> {
    if (input.name === undefined && input.icon === undefined) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_FAILED,
        'At least one of name or icon is required.',
      );
    }
    await this.getOwned(ledgerId, categoryId);
    try {
      const category = await this.prisma.category.update({
        where: { id: categoryId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.icon !== undefined ? { icon: input.icon } : {}),
        },
      });
      return this.toCategory(category);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw this.nameTaken();
      }
      throw error;
    }
  }

  /** 刪除分類，除非有任何交易引用它。 */
  async remove(ledgerId: string, categoryId: string): Promise<void> {
    await this.getOwned(ledgerId, categoryId);

    // 計數包含已軟刪除的交易：歷史紀錄必須保持可追溯（分類名不能憑空消失）。
    const referencing = await this.prisma.transaction.count({
      where: { categoryId },
    });
    if (referencing > 0) {
      throw new AppException(
        HttpStatus.CONFLICT,
        ErrorCode.CATEGORY_IN_USE,
        'Cannot delete a category that transactions reference.',
      );
    }

    await this.prisma.category.delete({ where: { id: categoryId } });
  }

  /**
   * 載入分類並確認它屬於指定帳本。不符時一律回 404，避免呼叫者藉此探測其他帳本
   * 裡有哪些分類。
   */
  private async getOwned(ledgerId: string, categoryId: string): Promise<CategoryRow> {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!category || category.ledgerId !== ledgerId) {
      throw new AppException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, 'Category not found.');
    }
    return category;
  }

  /**
   * 同一帳本、同一型別底下目前最大的 `sortOrder` + 1；一筆都沒有時回 0。
   *
   * 兩個人同時新增會拿到同一個值，這裡不加鎖——撞到的結果只是兩筆並列，
   * 次要排序鍵 `name` 會決定先後，順序仍然是確定的。為了一個純顯示用的欄位
   * 上交易鎖，代價不成比例。
   */
  private async nextSortOrder(
    ledgerId: string,
    type: CategoryType,
    client: Prisma.TransactionClient,
  ): Promise<number> {
    const last = await client.category.findFirst({
      where: { ledgerId, type },
      orderBy: { sortOrder: 'desc' },
      select: { sortOrder: true },
    });
    return last === null ? 0 : last.sortOrder + 1;
  }

  private nameTaken(): AppException {
    return new AppException(
      HttpStatus.CONFLICT,
      ErrorCode.CATEGORY_NAME_TAKEN,
      'A category with this name and type already exists.',
    );
  }

  private toCategory(category: CategoryRow): Category {
    return {
      id: category.id,
      name: category.name,
      icon: category.icon as CategoryIcon | null,
      // DB 的欄位與交易共用同一個 enum（含 TRANSFER），但分類永遠不會是轉帳：
      // 唯二的寫入路徑——DTO 與預設種子——都只接受 EXPENSE / INCOME。
      type: category.type as CategoryType,
      sortOrder: category.sortOrder,
      createdAt: category.createdAt.toISOString(),
    };
  }
}
