import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { referrerPolicy, xContentTypeOptions } from 'helmet';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import type { Env } from './config/env.validation';
import { corsOptions } from './config/cors-options';
import { installImportBodyParsers } from './imports/import-body-parser';
import { markAiRequestDeadline } from './ai/ai-request-context';

/**
 * 應用程式進入點（bootstrap）。在這裡把「全域」設定一次裝好：安全標頭、CORS、路由前綴、
 * 輸入驗證管線、統一錯誤 filter、Swagger 文件，最後開始監聽埠口。
 */
async function bootstrap() {
  const app = await NestFactory.create(AppModule.withImport(), { bodyParser: false });
  const config = app.get(ConfigService<Env, true>);

  // 只啟用 SEC-3 的 API 標頭。先於 CORS 設定，讓預檢回應也帶有標頭。
  // Swagger 文件沿用現有的資源載入規則。
  app.use(xContentTypeOptions(), referrerPolicy({ policy: 'no-referrer' }));

  /**
   * 只放行設定中的前端來源。Web 前端與 API 位於不同 port／網域（不同來源），
   * 瀏覽器預設會擋下跨來源請求，需由後端明示允許。
   *
   * 不開 `credentials`：認證走 Authorization 標頭的 Bearer token，不使用
   * cookie，因此毋須允許跨來源夾帶憑證——維持較嚴的設定。
   *
   * `CORS_ORIGIN` 支援逗號分隔的多個來源，驗證時已經拆成陣列
   * （見 `env.validation.ts`）。每一筆仍是完全比對，清單長短不影響嚴格程度。
   */
  app.enableCors(corsOptions(config));

  // 所有路由都掛在 /api 之下；Swagger UI 另外放在 /docs（見下方）。
  app.setGlobalPrefix('api');
  // AI 的期限要在讀請求內容之前起算，慢速上傳的時間才算在內。
  app.use('/api/ai/parse-transaction', markAiRequestDeadline);
  app.use('/api/ai/assistant-turns', markAiRequestDeadline);
  installImportBodyParsers(app);

  app.useGlobalPipes(
    new ValidationPipe({
      // 移除 DTO 未宣告的多餘屬性……
      whitelist: true,
      // ……而且只要出現這類屬性就直接退回請求，讓客戶端 payload 的錯字立刻現形，
      // 而不是被默默丟棄。
      forbidNonWhitelisted: true,
      // 把純 JSON 轉成 DTO 實例（並順帶轉換基本型別）。
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());

  // 正式環境不建立文件，也不掛載 UI 與 JSON 路由。
  if (process.env.NODE_ENV !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Ledger API')
      .setDescription('Personal & family expense tracking API')
      .setVersion('0.1.0')
      // 具名的 bearer 方案，讓 controller 用 @ApiBearerAuth('jwt') 選擇性套用。
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'jwt')
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    // 掛在 /docs（在 /api 前綴之外），是慣例的文件位置。
    SwaggerModule.setup('docs', app, document);
  }

  // 收到關機訊號時執行生命週期清理，讓 Prisma 釋放連線。
  app.enableShutdownHooks();

  // 位址與埠都取驗證過的設定；HOST 預設只聽本機（見 `env.validation.ts`）。
  await app.listen(config.get('PORT', { infer: true }), config.get('HOST', { infer: true }));
}
void bootstrap();
