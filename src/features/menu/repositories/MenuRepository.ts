import {
  menuService,
  type MenuCategory,
  type MenuItem,
  type MenuSearchOptions,
  type MenuStoreSnapshot,
} from "@/features/menu/services/menuService";
import type {
  CustomizationGroup,
  Product,
  ProductDetails,
  ProductPage,
  SearchSuggestion,
} from "@/features/menu/models";
import type { ApiResult } from "@/core/network/http";

/**
 * MenuRepository is the ONLY layer feature UI code may consume for
 * menu / product / customization data. It delegates to the live
 * `menuService`, which reads the `products` collection written by the
 * server-side Petpooja sync and scoped to this outlet's POS id through the
 * store's menu scope (`outletConfigService`). There is no mock service awaiting
 * a swap and no second HTTP catalogue: a transport change would land inside
 * `menuService` and the UI would be unaffected.
 */
export class MenuRepository {
  readonly name = "MenuRepository";
  constructor(private readonly service = menuService) {}

  listCategories(storeId?: string): Promise<ApiResult<MenuCategory[]>> {
    return this.service.listCategories(storeId);
  }
  listProducts(
    storeId?: string,
    categoryId?: string,
    page = 1,
    pageSize = 20,
  ): Promise<ApiResult<ProductPage>> {
    return this.service.listProducts(storeId, categoryId, page, pageSize);
  }
  getProduct(id: string, storeId?: string): Promise<ApiResult<ProductDetails | null>> {
    return this.service.getProduct(id, storeId);
  }
  listCustomizations(
    productId: string,
    storeId?: string,
  ): Promise<ApiResult<CustomizationGroup[]>> {
    return this.service.listCustomizations(productId, storeId);
  }
  listRelatedProducts(productId: string, storeId?: string): Promise<ApiResult<Product[]>> {
    return this.service.listRelatedProducts(productId, storeId);
  }
  listPopular(storeId?: string): Promise<ApiResult<Product[]>> {
    return this.service.listPopular(storeId);
  }
  listFeatured(storeId?: string): Promise<ApiResult<Product[]>> {
    return this.service.listFeatured(storeId);
  }
  search(storeId: string | undefined, query: string, opts?: MenuSearchOptions) {
    return this.service.search(storeId, query, opts);
  }
  suggest(storeId: string | undefined, query: string): Promise<ApiResult<SearchSuggestion[]>> {
    return this.service.suggest(storeId, query);
  }
  listTrending(storeId?: string): Promise<ApiResult<SearchSuggestion[]>> {
    return this.service.listTrending(storeId);
  }

  // Legacy passthroughs — still store-scoped: without a storeId they
  // resolve to an honest empty/failure, never an unscoped read.
  listItems(categoryId?: string, storeId?: string): Promise<ApiResult<MenuItem[]>> {
    return this.service.listItems(categoryId, storeId);
  }
  getItem(id: string, storeId?: string): Promise<ApiResult<MenuItem | null>> {
    return this.service.getItem(id, storeId);
  }

  // Real-time synchronization (<5s sync).
  subscribeCategories(
    storeId: string | undefined,
    callback: (result: ApiResult<MenuCategory[]>) => void,
  ): () => void {
    return this.service.subscribeCategories(storeId, callback);
  }

  subscribeProducts(
    storeId: string | undefined,
    categoryId: string | undefined,
    callback: (result: ApiResult<ProductPage>) => void,
    page = 1,
    pageSize = 40,
  ): () => void {
    return this.service.subscribeProducts(storeId, categoryId, callback, page, pageSize);
  }

  subscribeProduct(
    id: string,
    callback: (result: ApiResult<ProductDetails | null>) => void,
    storeId?: string,
  ): () => void {
    return this.service.subscribeProduct(id, callback, storeId);
  }

  /**
   * Whole store-scoped snapshot + explicit removals. The continuous menu needs
   * this to keep every already-rendered card current without a page-1 shape.
   */
  subscribeStoreProducts(
    storeId: string | undefined,
    callback: (result: ApiResult<MenuStoreSnapshot>) => void,
  ): () => void {
    return this.service.subscribeStoreProducts(storeId, callback);
  }
}

export const menuRepository = new MenuRepository();
