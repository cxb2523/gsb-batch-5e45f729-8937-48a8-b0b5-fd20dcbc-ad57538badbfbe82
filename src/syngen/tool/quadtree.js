/**
 * Provides a quadtree interface for storing and querying objects in two-dimensional space.
 * @interface
 * @see syngen.tool.quadtree.create
 * @todo Document private members
 */
syngen.tool.quadtree = {}

/**
 * Instantiates a new quadtree.
 * @param {Object} [options={}]
 * @param {Number} [options.height={@link syngen.const.maxSafeFloat|syngen.const.maxSafeFloat * 2}]
 *   Range of values along the y-axis.
 *   Typically this is set programmatically.
 * @param {Number} [options.maxItems=12]
 *   Number of items before the tree branches.
 *   This value is passed to child nodes.
 * @param {Number} [options.width={@link syngen.const.maxSafeFloat|syngen.const.maxSafeFloat * 2}]
 *   Range of values along the y-axis.
 *   Typically this is set programmatically.
 * @param {Number} [options.x={@link syngen.const.maxSafeFloat|-syngen.const.maxSafeFloat}]
 *   Lower bound for valeus along the x-axis.
 *   Typically this is set programmatically.
 * @param {Number} [options.y={@link syngen.const.maxSafeFloat|-syngen.const.maxSafeFloat}]
 *   Lower bound for valeus along the y-axis.
 *   Typically this is set programmatically.
 * @returns {syngen.tool.quadtree}
 * @static
 */
syngen.tool.quadtree.create = function (options = {}) {
  return Object.create(this.prototype).construct(options)
}

/**
 * Instantiates a new quadtree with `items` and `options`.
 * @param {Object[]} [items=[]]
 * @param {Object} [options={}]
 *   See {@link syngen.tool.quadree.create} for a full reference.
 * @returns {syngen.tool.quadtree}
 * @static
 */
syngen.tool.quadtree.from = function (items = [], options = {}) {
  const tree = this.create(options)

  for (const item of items) {
    tree.insert(item)
  }

  return tree
}

syngen.tool.quadtree.prototype = {
  /**
   * Clears all nodes and items.
   * @instance
   */
  clear: function () {
    this.items.length = 0
    this.itemMap.clear()
    this.nodes.length = 0
    return this
  },
  /**
   * Initializes the instance with `options`.
   * @instance
   * @param {Object} [options={}]
   * @private
   */
  construct: function ({
    height = syngen.const.maxSafeFloat * 2,
    itemMap = new Map(),
    maxItems = 12,
    parent = null,
    width = syngen.const.maxSafeFloat * 2,
    x = -syngen.const.maxSafeFloat,
    y = -syngen.const.maxSafeFloat,
  } = {}) {
    this.height = height
    this.items = []
    this.itemMap = itemMap
    this.maxItems = maxItems
    this.nodes = []
    this.parent = parent
    this.width = width
    this.x = x
    this.y = y

    this.center = {
      x: this.x + (this.width / 2),
      y: this.y + (this.height / 2),
    }

    this.radius = Math.max(this.height, this.width) / syngen.const.unit2

    return this
  },
  /**
   * Prepares the instance for garbage collection.
   * @instance
   */
  destroy: function () {
    return this.clear()
  },
  /**
   * Returns the items which satisfy `filterNode` and `filterItem`.
   * @param {Function} filterNode
   *   Returns `true` if the passed `center` and `radius` describing the node's bounding cube should be traversed.
   *   Use this as an optimization.
   * @param {Function} filterItem
   *   Returns whether the passed `item` is included in the result set.
   * @param {Array} [items=[]]
   *   Do not use. Used internally for performance.
   * @returns {Object[]}
   */
  filter: function (filterNode, filterItem, items = []) {
    if (!filterNode(this.center, this.radius)) {
      return items
    }

    if (this.items.length) {
      for (const item of this.items) {
        if (filterItem) {
          if (filterItem(item)) {
            items.push(item)
          }
        } else {
          items.push(item)
        }
      }
    } else if (this.nodes.length) {
      for (const node of this.nodes) {
        node.filter(filterNode, filterItem, items)
      }
    }

    return items
  },
  /**
   * Finds the closest item to `query` within `radius`.
   * If `query` is contained within the tree, then the next closest item is returned.
   * If no result is found, then `undefined` is returned.
   * @instance
   * @param {Object} query
   * @param {Number} query.x
   * @param {Number} query.y
   * @param {Number} [radius=Infinity]
   * @returns {Object|undefined}
   */
  find: function (query = {}, radius = Infinity) {
    if (!('x' in query && 'y' in query)) {
      return
    }

    if (
         isFinite(radius)
      && !this.intersects({
          height: radius * 2,
          width: radius * 2,
          x: query.x - radius,
          y: query.y - radius,
        })
    ) {
      return
    }

    const distance = ({x, y}) => ((x - query.x) ** 2) + ((y - query.y) ** 2),
      index = this.getIndex(query),
      radius2 = ((radius * (Math.sqrt(2) / 2)) ** 2) * 2

    if (index == -1) {
      let minDistance = radius2,
        result

      for (const item of this.items) {
        if (item === query) {
          continue
        }

        const d = distance(item)

        if (d < minDistance) {
          minDistance = d
          result = item
        }
      }

      return result
    }

    let result = this.nodes[index].find(query, radius)
    let minDistance = result ? distance(result) : radius2

    for (const node of this.nodes) {
      if (node === this.nodes[index]) {
        continue
      }

      const item = node.find(query, minDistance)

      if (!item) {
        continue
      }

      const d = distance(item)

      if (d < minDistance) {
        minDistance = d
        result = item
      }
    }

    return result
  },
  /**
   * Returns the node index for `item`.
   * @instance
   * @param {Object} item
   * @private
   */
  getIndex: function ({
    x = 0,
    y = 0,
  } = {}) {
    if (!this.nodes.length) {
      return -1
    }

    const xMid = this.x + (this.width / 2),
      yMid = this.y + (this.height / 2)

    if (x <= xMid && y <= yMid) {
      return 0
    }

    if (x >= xMid && y <= yMid) {
      return 1
    }

    if (x <= xMid && y >= yMid) {
      return 2
    }

    return 3
  },
  /**
   * Inserts `item` into the tree at its current position.
   * If `item` is already contained within the tree, then its previous record is removed first.
   * Therefore re-inserting an item is the supported way to move it, and duplicate inserts never produce duplicate results.
   * @instance
   * @param {Object} item
   */
  insert: function (item = {}) {
    if (!('x' in item && 'y' in item)) {
      return this
    }

    // Remove any stale record so moves and duplicate inserts stay consistent
    if (this.itemMap.has(item)) {
      this.remove(item)
    }

    const index = this.getIndex(item)

    if (index != -1) {
      this.nodes[index].insert(item)
      return this
    }

    this.items.push(item)
    this.itemMap.set(item, this)

    // TODO: Max depth constant to prevent call stack size exceeded
    if (this.items.length > this.maxItems) {
      this.split()
    }

    return this
  },
  /**
   * Returns whether this node intersects the rectangle `rect`.
   * @instance
   * @param {Object} rect
   * @param {Number} [rect.height=0]
   * @param {Number} [rect.width=0]
   * @param {Number} [rect.x=0]
   * @param {Number} [rect.y=0]
   * @returns {Boolean}
   * @see syngen.fn.intersects
   * @todo Define a rectangular prism utility or type
   */
  intersects: function (rect) {
    return syngen.fn.intersects(this, rect)
  },
  /**
   * Removes `item` from the tree, if it exists.
   * The item is located via an internal registry rather than its current coordinates,
   * so items which moved since insertion are still removed correctly.
   * Empty nodes left behind are collapsed to keep queries fast.
   * @instance
   * @param {Object} item
   */
  remove: function (item) {
    const node = this.itemMap.get(item)

    if (!node) {
      return this
    }

    const index = node.items.indexOf(item)

    if (index != -1) {
      node.items.splice(index, 1)
    }

    this.itemMap.delete(item)

    // Collapse ancestors whose children are all empty
    let ancestor = node.parent

    while (ancestor) {
      if (ancestor.nodes.every((child) => !child.items.length && !child.nodes.length)) {
        ancestor.nodes.length = 0
        ancestor = ancestor.parent
      } else {
        break
      }
    }

    return this
  },
  /**
   * Retrieves all items within the rectangle `rect`.
   * @instance
   * @param {Object} rect
   * @param {Number} [rect.height=0]
   * @param {Number} [rect.width=0]
   * @param {Number} [rect.x=0]
   * @param {Number} [rect.y=0]
   * @returns {Object[]}
   * @todo Define a rectangular prism utility or type
   */
  retrieve: function ({
    height = 0,
    width = 0,
    x = 0,
    y = 0,
  } = {}) {
    const items = []

    if (!this.intersects({height, width, x, y})) {
      return items
    }

    for (const item of this.items) {
      if (
           item.x >= x
        && item.x <= x + width
        && item.y >= y
        && item.y <= y + height
      ) {
        items.push(item)
      }
    }

    for (const node of this.nodes) {
      items.push(
        ...node.retrieve({height, width, x, y})
      )
    }

    return items
  },
  /**
   * Splits this node into four child nodes.
   * @instance
   * @private
   */
  split: function () {
    if (this.nodes.length) {
      return this
    }

    const height = this.height / 2,
      width = this.width / 2

    this.nodes[0] = syngen.tool.quadtree.create({
      height,
      itemMap: this.itemMap,
      maxItems: this.maxItems,
      parent: this,
      width,
      x: this.x,
      y: this.y,
    })

    this.nodes[1] = syngen.tool.quadtree.create({
      height,
      itemMap: this.itemMap,
      maxItems: this.maxItems,
      parent: this,
      width,
      x: this.x + width,
      y: this.y,
    })

    this.nodes[2] = syngen.tool.quadtree.create({
      height,
      itemMap: this.itemMap,
      maxItems: this.maxItems,
      parent: this,
      width,
      x: this.x,
      y: this.y + height,
    })

    this.nodes[3] = syngen.tool.quadtree.create({
      height,
      itemMap: this.itemMap,
      maxItems: this.maxItems,
      parent: this,
      width,
      x: this.x + width,
      y: this.y + height,
    })

    const items = this.items
    this.items = []

    for (const item of items) {
      this.itemMap.delete(item)
      const index = this.getIndex(item)
      this.nodes[index].insert(item)
    }

    return this
  },
}
