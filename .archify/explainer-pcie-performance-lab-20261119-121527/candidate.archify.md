# PCIe 系统性能实验室怎么读？ {#perf-lab}

默认 Gen4 ×8、50:50、512 B 下，**EP A → RP 链路**先到瓶颈：整批交付 17.6 GB/s，是链路理想 27.3 GB/s 的 64%；首片 RTT 310.7 ns，其中 DDR 服务 111 ns，占 35.7%。

- 去程字节更多：每 1024 B 业务要发 584 B（24 B MRd + 2×280 B MWr），返程只回 552 B CplD。
- 资源上界与链路理想同为 27.3 GB/s，默认配置没有更紧的 Tag、AXI 或 Credit 约束。
- RTT 的最大单跳是目标 DDR 服务 111 ns，占首片 35.7%。
- 改 Gen、读写比或节点带宽都会换瓶颈，需要用同一套口径重跑。

@answer scope="Gen4 ×8 · 50:50 · 512 B · 128 笔 · 默认模型参数未校准"
@meta locale=zh-CN

## 主路径经过哪些模块？ {#path}

@architecture id=pcie-path title="PCIe 主路径"
| cpu | CPU / DMA | backend |
| cmn | CMN / CHI | messagebus |
| root | Root Complex | backend |
| ep | EP A | backend |
| hostmem | Host DDR | database |
| epmem | EP HBM | database |
| cpu > cmn | CHI |
| cmn > root | AXI |
| root > ep | PCIe ×8 | emphasis |
| cmn > hostmem | DDR |
| ep > epmem | HBM |

Root Complex 是合并节点，内部含 RC Bridge、RP CTL 与 RP PHY；EP A 同样合并了 EP PHY、EP CTL 与 AXI Fabric。

## 首片 RTT 花在哪？ {#rtt}

```mermaid title="RTT 分段（首片 + 尾片，ns）"
xychart-beta horizontal
  x-axis ["去程", "目标 DDR", "回程", "尾片"]
  y-axis "ns" 0 --> 130
  bar "ns" [79.0, 111.0, 120.7, 17.7]
```

首片 310.7 ns = 去程 79.0 + 目标 111.0 + 回程 120.7；末片再加尾片 17.7 ns，得到 328.4 ns。尾片是两片 CplD 的间隔，只影响末片，不进入首片。

## 带宽被哪条方向限制？ {#bandwidth}

```mermaid title="吞吐对照（GB/s）"
xychart-beta horizontal
  x-axis ["链路理想", "资源上界", "整批交付"]
  y-axis "GB/s" 0 --> 30
  bar "GB/s" [27.3, 27.3, 17.6]
```

每条链路方向单独计费。EP A → RP 方向占用 64.4%，RP → EP 方向 60.9%；整批交付 17.6 GB/s 还包含启动与排空，因此低于链路理想 27.3 GB/s。

## 怎么在实验室里复核？ {#checks}

- [ ] 先看方向占用：EP A → RP 64.4%，RP → EP 60.9%；两者都未满 100%，差额来自整批边界与资源等待。
- [ ] 点 host.CMN 或 rc.AXI，核对占用条、峰值与累计等待；把 CMN 调到 8 GB/s，host.CMN 会变成金色瓶颈。
- [ ] 在「端到端延迟构成」核对 Q + L0 + 串行化 + 切换 = 首片 RTT；逐跳最大项应为 DDR。
- [ ] 用 1×–32× 慢放看事件顺序；Gen6 只给解析预算，不产生事件。
